//! 요청 바꿔치기와 원격 환경 등록 어댑터.
//!
//! 확장 -> CLI 방향(`RequestRewriter`)에서 airlock 세션 요청을 원격 환경으로 바꾸고, 그 전에 `environment/add` 를 보낸다.
//! CLI -> 확장 방향(`ResponseFilter`)에서는 wrapper 가 보낸 요청의 응답을 확장에 넘기지 않고 `RequestRewriter` 에 전한다.
//! 두 방향은 서로 다른 스레드에서 돌므로 응답은 채널로 주고받는다.

use std::collections::HashSet;
use std::io::{self, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::model::{RegisteredEnvironment, WrapperResponse};
use super::service;
use crate::relay::model::{Forwarded, LineForwarder};
use crate::relay::service::trim_line_end;
use crate::session;
use crate::session::model::SessionMetadata;

/// `environment/add` 응답을 기다리는 최대 시간. 등록은 접속하지 않고 끝나므로 넉넉하게 둔다.
const ENVIRONMENT_ADD_TIMEOUT: Duration = Duration::from_secs(15);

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
}

impl RequestRewriter {
    pub fn new(responses: Receiver<WrapperResponse>) -> Self {
        Self { responses, registered: None, next_request: 0, sessions: Vec::new(), ordinary_paths: HashSet::new() }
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

    /// 작업 폴더에 해당하는 세션의 최신 메타데이터를 읽는다. 메타데이터가 사라졌으면 None 을 반환한다.
    fn resolve(&self, path: &str) -> Option<SessionMetadata> {
        let known = self.find_known(path)?;
        let metadata = session::adapter::find_for_cwd(&known.shadow);
        if metadata.is_none()
        {
            log::warn!("airlock session metadata disappeared shadow={}", known.shadow);
        }
        metadata
    }

    /// 원격 환경이 아직 등록되지 않았거나 접속 정보가 바뀌었으면 `environment/add` 를 보내고 응답을 기다린다.
    ///
    /// 등록에 실패해도 바꾼 요청은 그대로 보낸다. 이때 CLI 가 알 수 없는 환경으로 오류를 내므로 로컬에서 실행되지 않는다.
    fn ensure_environment(&mut self, session: &SessionMetadata, dst: &mut dyn Write) -> io::Result<()> {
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
        let Some(session) = service::session_cwd(&message).and_then(|cwd| self.resolve(&cwd)) else {
            return pass(line, dst);
        };
        self.ensure_environment(&session, dst)?;
        service::rewrite(&mut message, &session);
        let sent = write_message(&message, dst)?;
        Ok(Forwarded::Rewritten(sent))
    }
}

/// CLI -> 확장 줄 전달자.
pub struct ResponseFilter {
    responses: Sender<WrapperResponse>,
}

impl ResponseFilter {
    pub fn new(responses: Sender<WrapperResponse>) -> Self {
        Self { responses }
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
        pass(line, dst)
    }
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

    /// shadow 디렉터리와 메타데이터를 만들고 shadow 경로를 반환한다.
    fn make_shadow(root: &Path) -> String {
        let shadow = root.join("proj");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        let metadata = json!({
            "version": SESSION_METADATA_VERSION,
            "shadowPath": shadow,
            "remoteAuthority": "ssh-remote+host",
            "remotePath": REMOTE,
            "environmentId": "airlock-proj",
            "execServerUrl": "ws://127.0.0.1:9000",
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
        let mut rewriter = RequestRewriter::new(receiver);
        let mut output: Vec<u8> = Vec::new();

        let thread = format!("{}\n", json!({"id": "a", "method": "thread/start", "params": {"cwd": shadow}}));
        let first = rewriter.forward(thread.as_bytes(), &mut output).expect("forward");
        let turn = format!("{}\n", json!({"id": "b", "method": "turn/start", "params": {"environments": [{"environmentId": "local", "cwd": shadow}]}}));
        rewriter.forward(turn.as_bytes(), &mut output).expect("forward");

        let sent = lines(&output);
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["method"], "environment/add");
        assert_eq!(sent[0]["id"], "airlock-codex:1");
        assert_eq!(sent[1]["params"]["cwd"], REMOTE);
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
        let mut rewriter = RequestRewriter::new(receiver);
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
    fn remote_path_alone_is_not_a_session() {
        let (_sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver);
        let mut output: Vec<u8> = Vec::new();
        let turn = format!("{}\n", json!({"id": "t", "method": "turn/start", "params": {"environments": [{"environmentId": "local", "cwd": REMOTE}]}}));
        assert_eq!(rewriter.forward(turn.as_bytes(), &mut output).expect("forward"), Forwarded::Passed);
    }

    #[test]
    fn ordinary_lines_pass_byte_for_byte() {
        let root = scratch_dir("rewrite-plain");
        let (_sender, receiver) = mpsc::channel();
        let mut rewriter = RequestRewriter::new(receiver);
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
        let mut filter = ResponseFilter::new(sender);
        let mut output: Vec<u8> = Vec::new();
        assert_eq!(filter.forward(b"{\"id\":\"airlock-codex:1\",\"result\":{}}\n", &mut output).expect("forward"), Forwarded::Dropped);
        assert_eq!(filter.forward(b"{\"id\":\"auth:1\",\"result\":{}}\n", &mut output).expect("forward"), Forwarded::Passed);
        assert_eq!(output, b"{\"id\":\"auth:1\",\"result\":{}}\n".to_vec());
        assert_eq!(receiver.try_recv().expect("response").id, "airlock-codex:1");
    }
}
