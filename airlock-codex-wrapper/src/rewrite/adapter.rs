//! 요청 바꿔치기와 원격 환경 등록 어댑터.
//!
//! 확장 -> CLI 방향(`RequestRewriter`)에서 airlock 세션 요청을 원격 환경으로 바꾸고, 그 전에 `environment/add` 를 보낸다.
//! CLI -> 확장 방향(`ResponseFilter`)에서는 wrapper 가 보낸 요청의 응답을 확장에 넘기지 않고 `RequestRewriter` 에 전한다.
//! 또 airlock 세션을 알아 둔 뒤에는 답변 속 원격 절대경로 파일 링크를 로컬 대리 파일 경로로 바꾼다(`link` 도메인).
//! 두 방향은 서로 다른 스레드에서 돌므로 응답은 채널로 주고받고, 알아 둔 세션의 링크 규칙은 `SharedLinkRoots` 로 함께 쓴다.

use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::model::{RegisteredEnvironment, WrapperResponse};
use super::service;
use crate::link;
use crate::link::adapter::LinkRewriter;
use crate::link::model::SharedLinkRoots;
use crate::relay::model::{Forwarded, LineForwarder};
use crate::relay::service::trim_line_end;
use crate::session;
use crate::session::model::SessionMetadata;

/// `environment/add` 응답을 기다리는 최대 시간. 등록은 접속하지 않고 끝나므로 넉넉하게 둔다.
const ENVIRONMENT_ADD_TIMEOUT: Duration = Duration::from_secs(15);

/// exec-server 가 준비되기를 기다리는 최대 시간. 창이 열릴 때 airlock 이 exec-server 를 띄우는 시간을 덮는다.
/// 기다리는 동안 확장 -> CLI 요청이 모두 멈추므로 짧게 둔다. 원격 Codex 를 처음 설치하는 경우처럼 더 오래 걸리면 그 요청은 오류로 끝난다.
const READY_TIMEOUT: Duration = Duration::from_secs(15);
/// 메타데이터를 다시 읽는 간격과 TCP 접속 확인 제한 시간.
const READY_POLL_INTERVAL: Duration = Duration::from_millis(500);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(500);

/// JSON-RPC 메시지 구분 문자.
const LINE_FEED: u8 = b'\n';

/// 이 창에서 알아 둔 airlock 세션. 메타데이터는 쓸 때마다 다시 읽어 접속 정보 변경을 반영한다.
struct KnownSession {
    /// 메타데이터를 찾은 작업 폴더(shadow) 문자열. 공식 확장이 보낸 그대로다.
    shadow: String,
    /// 원격 경로. 창을 다시 연 뒤 이어가는 대화는 이 경로로 온다.
    remote_path: String,
}

/// 확장 -> CLI 줄 전달자.
pub struct RequestRewriter {
    responses: Receiver<WrapperResponse>,
    registered: Option<RegisteredEnvironment>,
    next_request: u64,
    sessions: Vec<KnownSession>,
    /// 메타데이터가 없던 경로. 요청마다 파일을 확인하지 않기 위해 기억한다.
    ordinary_paths: HashSet<String>,
    ready_timeout: Duration,
    /// 기다리다 포기한 exec-server 주소(빈 값 포함). 메타데이터가 바뀔 때까지 다시 기다리지 않는다.
    abandoned_url: Option<String>,
    /// 알아 둔 세션의 링크 규칙. CLI -> 확장 방향이 답변의 파일 링크를 바꿀 때 쓴다.
    link_roots: SharedLinkRoots,
    /// 바꾼 요청의 스레드 id 와 그 세션의 shadow. 작업 폴더가 실리지 않은 턴 요청을 알아보는 데 쓴다.
    threads: HashMap<String, String>,
}

impl RequestRewriter {
    pub fn new(responses: Receiver<WrapperResponse>, link_roots: SharedLinkRoots) -> Self {
        Self { responses, registered: None, next_request: 0, sessions: Vec::new(), ordinary_paths: HashSet::new(), ready_timeout: READY_TIMEOUT, abandoned_url: None, link_roots, threads: HashMap::new() }
    }

    /// exec-server 준비를 기다리는 시간을 바꾼다. 테스트에서 기다리지 않게 할 때 쓴다.
    #[cfg(test)]
    fn with_ready_timeout(mut self, timeout: Duration) -> Self {
        self.ready_timeout = timeout;
        self
    }

    /// 요청에 실린 경로 중 shadow 가 있으면 세션으로 알아 둔다.
    fn learn(&mut self, message: &Value) {
        for path in service::candidate_paths(message)
        {
            if self.ordinary_paths.contains(&path) || self.find_known(&path).is_some()
            {
                continue;
            }
            match session::adapter::find_for_cwd(&path)
            {
                Some(metadata) =>
                {
                    log::info!("airlock session found shadow={} remote={} environment={}", path, metadata.remote_path, metadata.environment_id);
                    match session::service::link_dir_for(Path::new(&path)).and_then(|link_dir| link::service::link_root(&metadata.remote_path, link_dir))
                    {
                        Some(root) => self.link_roots.add(root),
                        None => log::warn!("chat file links stay unchanged for shadow={} remote={}", path, metadata.remote_path),
                    }
                    self.sessions.push(KnownSession { shadow: path, remote_path: metadata.remote_path });
                }
                None =>
                {
                    self.ordinary_paths.insert(path);
                }
            }
        }
    }

    /// shadow 또는 원격 경로가 일치하는 알아 둔 세션을 찾는다.
    fn find_known(&self, path: &str) -> Option<&KnownSession> {
        self.sessions.iter().find(|known| known.shadow == path || service::same_remote_path(&known.remote_path, path))
    }

    /// 작업 폴더에 해당하는 세션의 shadow 와 최신 메타데이터를 읽는다. 메타데이터가 사라졌으면 None 을 반환한다.
    fn resolve(&self, path: &str) -> Option<(String, SessionMetadata)> {
        let known = self.find_known(path)?;
        let metadata = session::adapter::find_for_cwd(&known.shadow);
        if metadata.is_none()
        {
            log::warn!("airlock session metadata disappeared shadow={}", known.shadow);
        }
        metadata.map(|metadata| (known.shadow.clone(), metadata))
    }

    /// exec-server 주소가 채워지고 TCP 로 접속될 때까지 메타데이터를 다시 읽으며 기다린다. 시간이 지나면 마지막으로 읽은 메타데이터를 반환한다.
    /// 한 번 포기한 주소로는 다시 기다리지 않는다. airlock 이 메타데이터를 고치면 그때 다시 기다린다.
    fn wait_until_ready(&mut self, shadow: &str, mut session: SessionMetadata) -> SessionMetadata {
        if self.registered.as_ref() == Some(&RegisteredEnvironment::from(&session)) || self.abandoned_url.as_deref() == Some(session.exec_server_url.as_str())
        {
            return session;
        }
        let deadline = Instant::now() + self.ready_timeout;
        loop
        {
            if session.is_ready() && is_reachable(&session.exec_server_url)
            {
                self.abandoned_url = None;
                return session;
            }
            if Instant::now() >= deadline
            {
                log::warn!("exec-server not ready after {:?} url={:?}", self.ready_timeout, session.exec_server_url);
                self.abandoned_url = Some(session.exec_server_url.clone());
                return session;
            }
            std::thread::sleep(READY_POLL_INTERVAL);
            if let Some(latest) = session::adapter::find_for_cwd(shadow)
            {
                session = latest;
            }
        }
    }

    /// 원격 환경이 아직 등록되지 않았거나 접속 정보가 바뀌었으면 `environment/add` 를 보내고 응답을 기다린다.
    ///
    /// 등록에 실패해도 바꾼 요청은 그대로 보낸다. 이때 CLI 가 알 수 없는 환경으로 오류를 내므로 로컬에서 실행되지 않는다.
    fn ensure_environment(&mut self, session: &SessionMetadata, dst: &mut dyn Write) -> io::Result<()> {
        if !session.is_ready()
        {
            log::warn!("exec-server is not prepared yet; {} stays unregistered and the request will fail instead of running locally", session.environment_id);
            return Ok(());
        }
        let wanted = RegisteredEnvironment::from(session);
        if self.registered.as_ref() == Some(&wanted)
        {
            return Ok(());
        }
        self.next_request += 1;
        let id = service::wrapper_request_id(self.next_request);
        write_message(&service::environment_add_request(&id, session), dst)?;
        log::info!("environment/add sent id={} environment={} url={}", id, session.environment_id, session.exec_server_url);
        match self.wait_response(&id)
        {
            Some(WrapperResponse { error: None, .. }) =>
            {
                log::info!("environment/add ok id={}", id);
                self.registered = Some(wanted);
            }
            Some(WrapperResponse { error: Some(err), .. }) => log::warn!("environment/add failed id={}: {}", id, err),
            None => log::warn!("environment/add timed out id={}", id),
        }
        Ok(())
    }

    /// 지정한 id 의 응답을 기다린다. 이전 요청의 늦은 응답은 버린다.
    fn wait_response(&self, id: &str) -> Option<WrapperResponse> {
        let deadline = Instant::now() + ENVIRONMENT_ADD_TIMEOUT;
        loop
        {
            let remaining = deadline.checked_duration_since(Instant::now())?;
            match self.responses.recv_timeout(remaining)
            {
                Ok(response) if response.id == id => return Some(response),
                Ok(stale) => log::debug!("ignoring stale wrapper response id={}", stale.id),
                Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => return None,
            }
        }
    }
}

impl LineForwarder for RequestRewriter {
    fn forward(&mut self, line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded> {
        let mut message = match serde_json::from_slice::<Value>(trim_line_end(line))
        {
            Ok(message) => message,
            Err(_) => return pass(line, dst),
        };
        self.learn(&message);
        let thread_id = service::thread_id(&message);
        let cwd = service::session_cwd(&message).or_else(|| thread_id.as_ref().and_then(|id| self.threads.get(id)).cloned());
        let Some((shadow, session)) = cwd.and_then(|cwd| self.resolve(&cwd)) else {
            return pass(line, dst);
        };
        if let Some(id) = thread_id
        {
            self.threads.insert(id, shadow.clone());
        }
        let session = self.wait_until_ready(&shadow, session);
        self.ensure_environment(&session, dst)?;
        let local_path = service::local_field_path(&shadow, &session.remote_path, Path::new(&session.remote_path).is_absolute()).to_owned();
        service::rewrite(&mut message, &session, &local_path);
        let sent = write_message(&message, dst)?;
        Ok(Forwarded::Rewritten(sent))
    }
}

/// CLI -> 확장 줄 전달자.
pub struct ResponseFilter {
    responses: Sender<WrapperResponse>,
    links: LinkRewriter,
}

impl ResponseFilter {
    pub fn new(responses: Sender<WrapperResponse>, link_roots: SharedLinkRoots) -> Self {
        Self { responses, links: LinkRewriter::new(link_roots) }
    }
}

impl LineForwarder for ResponseFilter {
    fn forward(&mut self, line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded> {
        if service::may_be_wrapper_response(line)
        {
            let response = serde_json::from_slice::<Value>(trim_line_end(line)).ok().and_then(|message| service::wrapper_response(&message));
            if let Some(response) = response
            {
                // 받는 쪽이 끝났으면 전할 곳이 없으므로 무시한다.
                let _ = self.responses.send(response);
                return Ok(Forwarded::Dropped);
            }
        }
        if let Some(message) = self.links.rewrite_line(line)
        {
            let sent = write_message(&message, dst)?;
            return Ok(Forwarded::Rewritten(sent));
        }
        pass(line, dst)
    }
}

/// exec-server 주소로 TCP 접속이 되는지 확인한다.
fn is_reachable(url: &str) -> bool {
    let Some(address) = service::socket_address(url) else {
        return false;
    };
    let Ok(addresses) = address.to_socket_addrs() else {
        return false;
    };
    addresses.into_iter().any(|socket| TcpStream::connect_timeout(&socket, CONNECT_TIMEOUT).is_ok())
}

/// 받은 줄을 그대로 쓴다.
fn pass(line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded> {
    dst.write_all(line)?;
    Ok(Forwarded::Passed)
}

/// 메시지를 한 줄로 직렬화해 쓰고, 쓴 바이트를 반환한다.
fn write_message(message: &Value, dst: &mut dyn Write) -> io::Result<Vec<u8>> {
    let mut sent = message.to_string().into_bytes();
    sent.push(LINE_FEED);
    dst.write_all(&sent)?;
    dst.flush()?;
    Ok(sent)
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::mpsc;

    use serde_json::json;

    use super::*;
    use crate::core::testing::{scratch_dir, write_file};
    use crate::session::model::SESSION_METADATA_VERSION;

    const REMOTE: &str = "/home/u/proj";

    /// 접속되지 않는 exec-server 주소. 테스트는 기다리지 않게 대기 시간을 0 으로 둔다.
    const UNREACHABLE_URL: &str = "ws://127.0.0.1:9000";

    /// shadow 디렉터리와 메타데이터를 만들고 shadow 경로를 반환한다.
    fn make_shadow(root: &Path) -> String {
        make_shadow_with(root, UNREACHABLE_URL)
    }

    /// 주어진 exec-server 주소로 shadow 디렉터리와 메타데이터를 만든다.
    fn make_shadow_with(root: &Path, exec_server_url: &str) -> String {
        let shadow = root.join("proj");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        let metadata = json!({
            "version": SESSION_METADATA_VERSION,
            "shadowPath": shadow,
            "remoteAuthority": "ssh-remote+host",
            "remotePath": REMOTE,
            "environmentId": "airlock-proj",
            "execServerUrl": exec_server_url,
        });
        write_file(&crate::session::service::metadata_path_for(&shadow).expect("path"), &metadata.to_string());
        shadow.to_str().expect("utf-8 path").to_owned()
    }

    fn lines(output: &[u8]) -> Vec<Value> {
        output.split(|&byte| byte == b'\n').filter(|line| !line.is_empty()).map(|line| serde_json::from_slice(line).expect("json line")).collect()
    }

    #[test]
    fn airlock_thread_registers_environment_once_and_is_rewritten() {
        let root = scratch_dir("rewrite-thread");
        let shadow = make_shadow(&root);
        let (sender, receiver) = mpsc::channel();
        sender.send(WrapperResponse { id: service::wrapper_request_id(1), error: None }).expect("send");
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();

        let thread = format!("{}\n", json!({"id": "a", "method": "thread/start", "params": {"cwd": shadow}}));
        let first = rewriter.forward(thread.as_bytes(), &mut output).expect("forward");
        let turn = format!("{}\n", json!({"id": "b", "method": "turn/start", "params": {"environments": [{"environmentId": "local", "cwd": shadow}]}}));
        rewriter.forward(turn.as_bytes(), &mut output).expect("forward");

        let sent = lines(&output);
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["method"], "environment/add");
        assert_eq!(sent[0]["id"], "airlock-codex:1");
        // Windows 에서는 원격 POSIX 경로가 로컬 절대경로가 아니므로 바깥 cwd 에 shadow 가 남는다.
        let expected_cwd = if Path::new(REMOTE).is_absolute() { REMOTE } else { shadow.as_str() };
        assert_eq!(sent[1]["params"]["cwd"], expected_cwd);
        assert_eq!(sent[1]["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
        assert_eq!(sent[2]["params"]["environments"][0]["environmentId"], "airlock-proj");
        assert!(matches!(first, Forwarded::Rewritten(_)));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resumed_thread_on_remote_path_is_rewritten_after_shadow_was_seen() {
        let root = scratch_dir("rewrite-resume");
        let shadow = make_shadow(&root);
        let (sender, receiver) = mpsc::channel();
        sender.send(WrapperResponse { id: service::wrapper_request_id(1), error: None }).expect("send");
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();

        let config = format!("{}\n", json!({"id": "c", "method": "config/read", "params": {"cwd": shadow}}));
        assert_eq!(rewriter.forward(config.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);
        let resume = format!("{}\n", json!({"id": "r", "method": "thread/resume", "params": {"threadId": "t", "cwd": REMOTE}}));
        assert!(matches!(rewriter.forward(resume.as_bytes(), &mut output).expect("forward"), Forwarded::Rewritten(_)));
        let turn = format!("{}\n", json!({"id": "t", "method": "turn/start", "params": {"environments": [{"environmentId": "local", "cwd": REMOTE}]}}));
        rewriter.forward(turn.as_bytes(), &mut output).expect("forward");

        let sent = lines(&output);
        let methods: Vec<&str> = sent.iter().map(|message| message["method"].as_str().unwrap_or_default()).collect();
        assert_eq!(methods, vec!["config/read", "environment/add", "thread/resume", "turn/start"]);
        assert_eq!(sent[3]["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn turn_without_paths_on_resumed_thread_gets_remote_environment() {
        let root = scratch_dir("rewrite-thread-id");
        let shadow = make_shadow(&root);
        let (sender, receiver) = mpsc::channel();
        sender.send(WrapperResponse { id: service::wrapper_request_id(1), error: None }).expect("send");
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();

        let resume = format!("{}\n", json!({"id": "r", "method": "thread/resume", "params": {"threadId": "t1", "cwd": shadow}}));
        rewriter.forward(resume.as_bytes(), &mut output).expect("forward");
        let turn = format!("{}\n", json!({"id": "a", "method": "turn/start", "params": {"threadId": "t1", "cwd": null}}));
        assert!(matches!(rewriter.forward(turn.as_bytes(), &mut output).expect("forward"), Forwarded::Rewritten(_)));
        let other = format!("{}\n", json!({"id": "b", "method": "turn/start", "params": {"threadId": "t2", "cwd": null}}));
        assert_eq!(rewriter.forward(other.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);

        let sent = lines(&output);
        assert_eq!(sent[2]["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
        assert!(sent[3]["params"].get("environments").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn pending_session_is_rewritten_without_registering() {
        let root = scratch_dir("rewrite-pending");
        let shadow = make_shadow_with(&root, "");
        let (_sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();
        let thread = format!("{}\n", json!({"id": "a", "method": "thread/start", "params": {"cwd": shadow}}));
        assert!(matches!(rewriter.forward(thread.as_bytes(), &mut output).expect("forward"), Forwarded::Rewritten(_)));
        let sent = lines(&output);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["method"], "thread/start");
        assert_eq!(sent[0]["params"]["environments"][0]["environmentId"], "airlock-proj");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reachable_exec_server_is_registered_without_waiting() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("ws://{}", listener.local_addr().expect("address"));
        let root = scratch_dir("rewrite-ready");
        let shadow = make_shadow_with(&root, &url);
        let (sender, receiver) = mpsc::channel();
        sender.send(WrapperResponse { id: service::wrapper_request_id(1), error: None }).expect("send");
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default());
        let mut output: Vec<u8> = Vec::new();
        let started = Instant::now();
        let thread = format!("{}\n", json!({"id": "a", "method": "thread/start", "params": {"cwd": shadow}}));
        rewriter.forward(thread.as_bytes(), &mut output).expect("forward");
        assert!(started.elapsed() < READY_TIMEOUT);
        let sent = lines(&output);
        assert_eq!(sent[0]["method"], "environment/add");
        assert_eq!(sent[0]["params"]["execServerUrl"], url);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_path_alone_is_not_a_session() {
        let (_sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();
        let turn = format!("{}\n", json!({"id": "t", "method": "turn/start", "params": {"environments": [{"environmentId": "local", "cwd": REMOTE}]}}));
        assert_eq!(rewriter.forward(turn.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);
    }

    #[test]
    fn ordinary_lines_pass_byte_for_byte() {
        let root = scratch_dir("rewrite-plain");
        let (_sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver, SharedLinkRoots::default()).with_ready_timeout(Duration::ZERO);
        let mut output: Vec<u8> = Vec::new();
        let line = format!("{}\r\n", json!({"id": 1, "method": "thread/start", "params": {"cwd": root}}));
        assert_eq!(rewriter.forward(line.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);
        assert_eq!(rewriter.forward(b"not json\n", &mut output).expect("forward"), Forwarded::Passed);
        assert_eq!(output, format!("{}not json\n", line).into_bytes());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn wrapper_responses_are_dropped_and_handed_over() {
        let (sender, receiver) = mpsc::channel();
        let mut filter = ResponseFilter::new(sender, SharedLinkRoots::default());
        let mut output: Vec<u8> = Vec::new();
        assert_eq!(filter.forward(b"{\"id\":\"airlock-codex:1\",\"result\":{}}\n", &mut output).expect("forward"), Forwarded::Dropped);
        assert_eq!(filter.forward(b"{\"id\":\"auth:1\",\"result\":{}}\n", &mut output).expect("forward"), Forwarded::Passed);
        assert_eq!(output, b"{\"id\":\"auth:1\",\"result\":{}}\n".to_vec());
        assert_eq!(receiver.try_recv().expect("response").id, "airlock-codex:1");
    }

    #[test]
    fn chat_links_are_rewritten_after_session_is_learned() {
        let root = scratch_dir("rewrite-links");
        let shadow = make_shadow(&root);
        let link_roots = SharedLinkRoots::default();
        let (sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver, link_roots.clone()).with_ready_timeout(Duration::ZERO);
        let mut filter = ResponseFilter::new(sender, link_roots);
        let completed = format!("{}\n", json!({"method": "item/completed", "params": {"threadId": "t", "item": {"type": "agentMessage", "id": "i", "text": "[Makefile](/home/u/proj/Makefile:3)"}}}));

        let mut output: Vec<u8> = Vec::new();
        assert_eq!(filter.forward(completed.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);

        let config = format!("{}\n", json!({"id": "c", "method": "config/read", "params": {"cwd": shadow}}));
        rewriter.forward(config.as_bytes(), &mut Vec::new()).expect("forward");
        let mut output: Vec<u8> = Vec::new();
        assert!(matches!(filter.forward(completed.as_bytes(), &mut output).expect("forward"), Forwarded::Rewritten(_)));
        let link_dir = session::service::link_dir_for(Path::new(&shadow)).expect("link dir");
        let placeholder = link::service::placeholder_path(&link_dir, "/home/u/proj/Makefile").expect("placeholder");
        assert_eq!(lines(&output)[0]["params"]["item"]["text"], format!("[Makefile](<{}:3>)", link::service::markdown_path(&placeholder)));
        assert!(placeholder.is_file());

        let delta = b"{\"method\":\"item/agentMessage/delta\",\"params\":{\"delta\":\"see /home/u/proj/a\"}}\n";
        let mut output: Vec<u8> = Vec::new();
        assert_eq!(filter.forward(delta, &mut output).expect("forward"), Forwarded::Passed);
        assert_eq!(output, delta.to_vec());
        let _ = std::fs::remove_dir_all(&root);
    }
}
