//! airlock 세션 요청을 원격 환경으로 바꾸는 순수 함수. I/O 는 하지 않는다.
//!
//! 공식 확장은 shadow 를 작업 폴더로, `local` 을 실행 환경으로 보낸다.
//! 원격 환경 하나만 남기는 이유: 환경이 2개 이상이면 모델이 툴 인자로 `local` 을 고를 수 있다.

use serde_json::{json, Map, Value};

use super::model::{WrapperResponse, WRAPPER_REQUEST_PREFIX};
use crate::session::model::SessionMetadata;

/// 바꿔치기 대상 메서드와 wrapper 가 보내는 메서드 (app-server v2 프로토콜).
const THREAD_START: &str = "thread/start";
const THREAD_RESUME: &str = "thread/resume";
const THREAD_FORK: &str = "thread/fork";
const TURN_START: &str = "turn/start";
const ENVIRONMENT_ADD: &str = "environment/add";

/// JSON-RPC 와 app-server 요청의 필드 이름.
const FIELD_ID: &str = "id";
const FIELD_METHOD: &str = "method";
const FIELD_PARAMS: &str = "params";
const FIELD_ERROR: &str = "error";
const FIELD_MESSAGE: &str = "message";
const FIELD_CWD: &str = "cwd";
const FIELD_CWDS: &str = "cwds";
const FIELD_ROOTS: &str = "runtimeWorkspaceRoots";
const FIELD_ENVIRONMENTS: &str = "environments";
const FIELD_ENVIRONMENT_ID: &str = "environmentId";
const FIELD_THREAD_ID: &str = "threadId";
const FIELD_EXEC_SERVER_URL: &str = "execServerUrl";
const FIELD_AUTH_BEARER_TOKEN: &str = "authBearerToken";

/// wrapper 요청 id 를 만든다.
pub fn wrapper_request_id(sequence: u64) -> String {
    format!("{}{}", WRAPPER_REQUEST_PREFIX, sequence)
}

/// 바꿔치기 대상 요청이면 airlock 세션 판별에 쓸 작업 폴더를 반환한다.
///
/// 스레드 요청은 `cwd`, 턴 요청은 `cwd`, 첫 실행 환경의 `cwd`, 첫 작업 루트 순으로 쓴다. 응답과 알림은 대상이 아니다.
/// 이어가는 대화의 턴 요청은 `cwd` 가 null 이고 `environments` 가 없으며 작업 루트에만 shadow 가 온다 (관측).
pub fn session_cwd(message: &Value) -> Option<String> {
    message.get(FIELD_ID)?;
    let params = message.get(FIELD_PARAMS)?;
    let cwd = match message.get(FIELD_METHOD)?.as_str()?
    {
        THREAD_START | THREAD_RESUME | THREAD_FORK => params.get(FIELD_CWD)?.as_str(),
        TURN_START => params.get(FIELD_CWD).and_then(Value::as_str).or_else(|| first_environment_cwd(params)).or_else(|| first_root(params)),
        _ => None,
    };
    cwd.map(str::to_owned)
}

/// 첫 실행 환경의 작업 폴더를 반환한다.
fn first_environment_cwd(params: &Value) -> Option<&str> {
    params.get(FIELD_ENVIRONMENTS)?.as_array()?.first()?.get(FIELD_CWD)?.as_str()
}

/// 첫 작업 루트를 반환한다.
fn first_root(params: &Value) -> Option<&str> {
    params.get(FIELD_ROOTS)?.as_array()?.first()?.as_str()
}

/// 기존 스레드를 대상으로 하는 요청(`thread/resume`, `thread/fork`, `turn/start`)의 스레드 id 를 반환한다.
/// 작업 폴더가 실리지 않은 턴 요청을 앞서 바꾼 스레드로 알아보는 데 쓴다.
pub fn thread_id(message: &Value) -> Option<String> {
    message.get(FIELD_ID)?;
    match message.get(FIELD_METHOD)?.as_str()?
    {
        THREAD_RESUME | THREAD_FORK | TURN_START => message.get(FIELD_PARAMS)?.get(FIELD_THREAD_ID)?.as_str().map(str::to_owned),
        _ => None,
    }
}

/// 요청에 실린 작업 폴더 후보를 모두 반환한다. airlock 세션을 미리 알아 두는 데 쓴다.
///
/// 창을 다시 연 뒤 이어가는 대화는 shadow 대신 원격 경로로 오므로, 그 전에 오는 `config/read`, `hooks/list` 등의 shadow 경로로 세션을 알아 둔다.
pub fn candidate_paths(message: &Value) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    if message.get(FIELD_ID).is_none() || message.get(FIELD_METHOD).is_none()
    {
        return paths;
    }
    let Some(params) = message.get(FIELD_PARAMS) else {
        return paths;
    };
    let mut push = |value: Option<&Value>| {
        if let Some(path) = value.and_then(Value::as_str).filter(|path| !path.is_empty())
        {
            if !paths.iter().any(|known| known == path)
            {
                paths.push(path.to_owned());
            }
        }
    };
    push(params.get(FIELD_CWD));
    for field in [FIELD_CWDS, FIELD_ROOTS]
    {
        for item in params.get(field).and_then(Value::as_array).into_iter().flatten()
        {
            push(Some(item));
        }
    }
    for environment in params.get(FIELD_ENVIRONMENTS).and_then(Value::as_array).into_iter().flatten()
    {
        push(environment.get(FIELD_CWD));
    }
    paths
}

/// exec-server 주소 스킴.
const WEBSOCKET_SCHEMES: [&str; 2] = ["ws://", "wss://"];
/// 주소의 authority 가 끝나는 문자.
const AUTHORITY_END: [char; 3] = ['/', '?', '#'];

/// WebSocket 주소에서 접속할 `host:port` 를 꺼낸다. 포트가 없거나 형식이 다르면 None.
/// exec-server 가 준비됐는지 TCP 접속으로 확인할 때 쓴다.
pub fn socket_address(url: &str) -> Option<String> {
    let rest = WEBSOCKET_SCHEMES.iter().find_map(|scheme| url.get(..scheme.len()).filter(|head| head.eq_ignore_ascii_case(scheme)).map(|_| &url[scheme.len()..]))?;
    let authority = rest.split(AUTHORITY_END).next()?;
    let port = authority.rsplit_once(':')?.1;
    if authority.is_empty() || port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) || authority.ends_with(']')
    {
        return None;
    }
    Some(authority.to_owned())
}

/// 원격 경로 구분 문자. 원격은 POSIX 경로다.
const REMOTE_SEPARATOR: char = '/';

/// 두 원격 경로가 같은지 끝의 `/` 를 무시하고 비교한다.
pub fn same_remote_path(left: &str, right: &str) -> bool {
    normalize_remote_path(left) == normalize_remote_path(right)
}

/// 끝의 `/` 를 뗀 원격 경로를 반환한다. 루트는 `/` 로 둔다.
fn normalize_remote_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches(REMOTE_SEPARATOR);
    if trimmed.is_empty() && path.starts_with(REMOTE_SEPARATOR)
    {
        &path[..1]
    }
    else
    {
        trimmed
    }
}

/// 요청의 바깥 `cwd`, `runtimeWorkspaceRoots` 에 넣을 경로를 고른다. CLI 는 이 두 필드를 로컬 경로로 해석한다.
///
/// 원격 경로가 로컬에서도 절대경로이면(macOS, Linux) 원격 경로를 쓴다. Windows CLI 는 POSIX 원격 경로가 든 작업 루트를
/// 거부하고(`AbsolutePathBuf deserialized without a base path`) `cwd` 는 현재 드라이브 경로(`C:\home\...`)로 바꾸므로 shadow 를 쓴다.
/// 어느 쪽이든 명령 실행과 파일 수정은 실행 환경의 `cwd`(원격 경로)를 따라 원격에서 처리된다 (확인).
pub fn local_field_path<'a>(shadow: &'a str, remote_path: &'a str, remote_is_local_absolute: bool) -> &'a str {
    if remote_is_local_absolute
    {
        remote_path
    }
    else
    {
        shadow
    }
}

/// 요청의 작업 폴더와 실행 환경을 원격으로 바꾼다. 대상 메서드가 아니면 그대로 둔다.
/// `local_path` 는 바깥 `cwd`, `runtimeWorkspaceRoots` 에 넣을 경로다 (`local_field_path` 참고).
///
/// - `thread/start`: `cwd`, `runtimeWorkspaceRoots` 를 `local_path` 로 바꾸고 `environments` 를 원격 환경 하나로 정한다.
/// - `thread/resume`, `thread/fork`: `cwd`, `runtimeWorkspaceRoots` 를 바꾼다. `environments` 는 넣지 않는다.
///   `thread/resume` 에 `environments` 를 넣자 Windows 에서 명령이 로컬 셸로 실행됐다 (관측).
/// - `turn/start`: `environments` 를 원격 환경 하나로 정하고, `cwd`, `runtimeWorkspaceRoots` 가 있으면 바꾼다.
///   이어가는 대화는 실행 환경의 작업 폴더를 `thread/resume` 의 `cwd` 로 다시 정하므로, Windows 에서는 shadow 가 원격 작업 폴더가 되어
///   명령이 거부된다 (`sandbox cwd URI ... is invalid`). 그래서 턴마다 원격 작업 폴더를 넣는다.
pub fn rewrite(message: &mut Value, session: &SessionMetadata, local_path: &str) {
    let method = message.get(FIELD_METHOD).and_then(Value::as_str).map(str::to_owned);
    let Some(params) = message.get_mut(FIELD_PARAMS).and_then(Value::as_object_mut) else {
        return;
    };
    match method.as_deref()
    {
        Some(THREAD_START) =>
        {
            let keep_roots = has_roots(params.get(FIELD_ROOTS));
            replace_cwd(params, local_path);
            replace_roots(params, local_path);
            params.insert(String::from(FIELD_ENVIRONMENTS), json!([environment_entry(session, keep_roots)]));
        }
        Some(THREAD_RESUME) | Some(THREAD_FORK) =>
        {
            replace_cwd(params, local_path);
            replace_roots(params, local_path);
        }
        Some(TURN_START) =>
        {
            let keep_roots = params.get(FIELD_ENVIRONMENTS).and_then(Value::as_array).and_then(|items| items.first()).map_or(true, |item| has_roots(item.get(FIELD_ROOTS)));
            params.insert(String::from(FIELD_ENVIRONMENTS), json!([environment_entry(session, keep_roots)]));
            replace_cwd(params, local_path);
            replace_roots(params, local_path);
        }
        _ => {}
    }
}

/// 작업 루트 목록이 비어 있지 않은지 확인한다. 없으면 작업 폴더를 루트로 쓰므로 있는 것으로 본다.
fn has_roots(roots: Option<&Value>) -> bool {
    !matches!(roots, Some(Value::Array(items)) if items.is_empty())
}

/// 문자열 `cwd` 를 지정한 경로로 바꾼다. 없거나 null 이면 그대로 둔다.
fn replace_cwd(params: &mut Map<String, Value>, path: &str) {
    if let Some(cwd) = params.get_mut(FIELD_CWD).filter(|cwd| cwd.is_string())
    {
        *cwd = json!(path);
    }
}

/// 비어 있지 않은 작업 루트 목록을 지정한 경로 하나로 바꾼다. shadow 와 로컬에서 본 원격 경로를 함께 대신한다.
fn replace_roots(params: &mut Map<String, Value>, path: &str) {
    if let Some(roots) = params.get_mut(FIELD_ROOTS).filter(|roots| has_roots(Some(roots)) && roots.is_array())
    {
        *roots = json!([path]);
    }
}

/// 원격 실행 환경 항목을 만든다. 작업 루트가 비어 있던 요청(제목 생성 스레드 등)은 비어 있게 둔다.
fn environment_entry(session: &SessionMetadata, keep_roots: bool) -> Value {
    let mut entry = json!({ FIELD_ENVIRONMENT_ID: session.environment_id, FIELD_CWD: session.remote_path });
    if !keep_roots
    {
        entry[FIELD_ROOTS] = json!([]);
    }
    entry
}

/// 원격 환경을 등록하는 `environment/add` 요청을 만든다.
pub fn environment_add_request(id: &str, session: &SessionMetadata) -> Value {
    let mut params = json!({ FIELD_ENVIRONMENT_ID: session.environment_id, FIELD_EXEC_SERVER_URL: session.exec_server_url });
    if let Some(token) = &session.auth_bearer_token
    {
        params[FIELD_AUTH_BEARER_TOKEN] = json!(token);
    }
    json!({ FIELD_ID: id, FIELD_METHOD: ENVIRONMENT_ADD, FIELD_PARAMS: params })
}

/// 줄에 wrapper 요청 id 접두어가 들어 있는지 확인한다. 모든 응답을 해석하지 않기 위한 빠른 판별이다.
pub fn may_be_wrapper_response(line: &[u8]) -> bool {
    let prefix = WRAPPER_REQUEST_PREFIX.as_bytes();
    line.windows(prefix.len()).any(|window| window == prefix)
}

/// wrapper 가 보낸 요청에 대한 응답이면 id 와 오류 내용을 반환한다.
pub fn wrapper_response(message: &Value) -> Option<WrapperResponse> {
    if message.get(FIELD_METHOD).is_some()
    {
        return None;
    }
    let id = message.get(FIELD_ID)?.as_str()?;
    if !id.starts_with(WRAPPER_REQUEST_PREFIX)
    {
        return None;
    }
    let error = message.get(FIELD_ERROR).map(|error| error.get(FIELD_MESSAGE).and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| error.to_string()));
    Some(WrapperResponse { id: id.to_owned(), error })
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::session::model::SESSION_METADATA_VERSION;

    const SHADOW: &str = "/local/shadow/proj";
    const REMOTE: &str = "/home/u/proj";
    const WINDOWS_SHADOW: &str = "c:\\Users\\me\\shadows\\proj";

    fn session(token: Option<&str>) -> SessionMetadata {
        SessionMetadata {
            version: SESSION_METADATA_VERSION,
            shadow_path: PathBuf::from(SHADOW),
            remote_authority: String::from("ssh-remote+host"),
            remote_path: String::from(REMOTE),
            environment_id: String::from("airlock-proj"),
            exec_server_url: String::from("ws://127.0.0.1:9000"),
            auth_bearer_token: token.map(str::to_owned),
        }
    }

    #[test]
    fn session_cwd_comes_from_thread_and_turn_requests() {
        assert_eq!(session_cwd(&json!({"id": "1", "method": "thread/start", "params": {"cwd": SHADOW}})).as_deref(), Some(SHADOW));
        assert_eq!(session_cwd(&json!({"id": "2", "method": "thread/resume", "params": {"threadId": "t", "cwd": SHADOW}})).as_deref(), Some(SHADOW));
        let turn = json!({"id": "3", "method": "turn/start", "params": {"cwd": null, "environments": [{"environmentId": "local", "cwd": SHADOW}]}});
        assert_eq!(session_cwd(&turn).as_deref(), Some(SHADOW));
    }

    #[test]
    fn other_messages_have_no_session_cwd() {
        assert_eq!(session_cwd(&json!({"id": "1", "method": "config/read", "params": {"cwd": SHADOW}})), None);
        assert_eq!(session_cwd(&json!({"method": "thread/start", "params": {"cwd": SHADOW}})), None);
        assert_eq!(session_cwd(&json!({"id": "1", "method": "turn/start", "params": {"cwd": null}})), None);
        assert_eq!(session_cwd(&json!({"id": "1", "method": "turn/start", "params": {"cwd": null, "runtimeWorkspaceRoots": []}})), None);
    }

    #[test]
    fn thread_start_moves_to_remote_environment() {
        let mut message = json!({"id": "1", "method": "thread/start", "params": {"cwd": SHADOW, "runtimeWorkspaceRoots": [SHADOW, REMOTE], "permissions": ":workspace"}});
        rewrite(&mut message, &session(None), REMOTE);
        let params = &message["params"];
        assert_eq!(params["cwd"], REMOTE);
        assert_eq!(params["runtimeWorkspaceRoots"], json!([REMOTE]));
        assert_eq!(params["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
        assert_eq!(params["permissions"], ":workspace");
    }

    #[test]
    fn local_fields_use_shadow_when_remote_path_is_not_local_absolute() {
        assert_eq!(local_field_path(SHADOW, REMOTE, true), REMOTE);
        assert_eq!(local_field_path(WINDOWS_SHADOW, REMOTE, false), WINDOWS_SHADOW);
    }

    #[test]
    fn windows_thread_start_keeps_shadow_outside_and_remote_in_environment() {
        let mut message = json!({"id": "1", "method": "thread/start", "params": {"cwd": WINDOWS_SHADOW, "runtimeWorkspaceRoots": [WINDOWS_SHADOW, "\\home\\u\\proj"]}});
        rewrite(&mut message, &session(None), WINDOWS_SHADOW);
        let params = &message["params"];
        assert_eq!(params["cwd"], WINDOWS_SHADOW);
        assert_eq!(params["runtimeWorkspaceRoots"], json!([WINDOWS_SHADOW]));
        assert_eq!(params["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
    }

    #[test]
    fn thread_without_roots_keeps_empty_roots() {
        let mut message = json!({"id": "1", "method": "thread/start", "params": {"cwd": SHADOW, "runtimeWorkspaceRoots": [], "ephemeral": true}});
        rewrite(&mut message, &session(None), REMOTE);
        assert_eq!(message["params"]["runtimeWorkspaceRoots"], json!([]));
        assert_eq!(message["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE, "runtimeWorkspaceRoots": []}]));
    }

    #[test]
    fn turn_start_replaces_local_environment() {
        let mut message = json!({"id": "1", "method": "turn/start", "params": {"threadId": "t", "cwd": null, "environments": [{"environmentId": "local", "cwd": SHADOW, "runtimeWorkspaceRoots": [SHADOW, REMOTE]}]}});
        rewrite(&mut message, &session(None), REMOTE);
        assert_eq!(message["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
        assert_eq!(message["params"]["cwd"], Value::Null);
    }

    #[test]
    fn turn_start_without_environments_gets_remote_environment() {
        let mut message = json!({"id": "1", "method": "turn/start", "params": {"threadId": "t", "cwd": SHADOW}});
        rewrite(&mut message, &session(None), REMOTE);
        assert_eq!(message["params"]["cwd"], REMOTE);
        assert_eq!(message["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
    }

    #[test]
    fn resumed_windows_turn_is_found_by_root_and_gets_remote_environment() {
        let mut message = json!({"id": "1", "method": "turn/start", "params": {"threadId": "t", "cwd": null, "runtimeWorkspaceRoots": [WINDOWS_SHADOW]}});
        assert_eq!(session_cwd(&message).as_deref(), Some(WINDOWS_SHADOW));
        rewrite(&mut message, &session(None), WINDOWS_SHADOW);
        assert_eq!(message["params"]["cwd"], Value::Null);
        assert_eq!(message["params"]["runtimeWorkspaceRoots"], json!([WINDOWS_SHADOW]));
        assert_eq!(message["params"]["environments"], json!([{"environmentId": "airlock-proj", "cwd": REMOTE}]));
    }

    #[test]
    fn thread_id_comes_from_requests_on_existing_threads() {
        assert_eq!(thread_id(&json!({"id": "1", "method": "turn/start", "params": {"threadId": "t1"}})).as_deref(), Some("t1"));
        assert_eq!(thread_id(&json!({"id": "2", "method": "thread/resume", "params": {"threadId": "t2", "cwd": SHADOW}})).as_deref(), Some("t2"));
        assert_eq!(thread_id(&json!({"id": "3", "method": "thread/start", "params": {"threadId": "t3"}})), None);
        assert_eq!(thread_id(&json!({"method": "turn/start", "params": {"threadId": "t4"}})), None);
    }

    #[test]
    fn thread_resume_changes_paths_only() {
        let mut message = json!({"id": "1", "method": "thread/resume", "params": {"threadId": "t", "cwd": SHADOW, "runtimeWorkspaceRoots": [SHADOW]}});
        rewrite(&mut message, &session(None), REMOTE);
        assert_eq!(message["params"]["cwd"], REMOTE);
        assert_eq!(message["params"]["runtimeWorkspaceRoots"], json!([REMOTE]));
        assert!(message["params"].get("environments").is_none());
    }

    #[test]
    fn environment_add_carries_token_only_when_present() {
        let request = environment_add_request("airlock-codex:1", &session(None));
        assert_eq!(request, json!({"id": "airlock-codex:1", "method": "environment/add", "params": {"environmentId": "airlock-proj", "execServerUrl": "ws://127.0.0.1:9000"}}));
        let request = environment_add_request("airlock-codex:2", &session(Some("secret")));
        assert_eq!(request["params"]["authBearerToken"], "secret");
    }

    #[test]
    fn wrapper_responses_are_recognized() {
        let ok = json!({"id": wrapper_request_id(7), "result": {}});
        assert_eq!(wrapper_response(&ok), Some(WrapperResponse { id: String::from("airlock-codex:7"), error: None }));
        let failed = json!({"id": "airlock-codex:8", "error": {"code": -32600, "message": "bad url"}});
        assert_eq!(wrapper_response(&failed).and_then(|response| response.error).as_deref(), Some("bad url"));
        assert_eq!(wrapper_response(&json!({"id": "auth:1", "result": {}})), None);
        assert_eq!(wrapper_response(&json!({"id": "airlock-codex:9", "method": "x"})), None);
    }

    #[test]
    fn candidate_paths_cover_every_path_field_once() {
        let message = json!({"id": "1", "method": "plugin/installed", "params": {"cwd": SHADOW, "cwds": [SHADOW, REMOTE], "runtimeWorkspaceRoots": [REMOTE], "environments": [{"environmentId": "local", "cwd": "/other"}]}});
        assert_eq!(candidate_paths(&message), vec![String::from(SHADOW), String::from(REMOTE), String::from("/other")]);
        assert!(candidate_paths(&json!({"method": "x", "params": {"cwd": SHADOW}})).is_empty());
        assert!(candidate_paths(&json!({"id": "1", "result": {"cwd": SHADOW}})).is_empty());
    }

    #[test]
    fn socket_address_comes_from_websocket_url() {
        assert_eq!(socket_address("ws://localhost:51234").as_deref(), Some("localhost:51234"));
        assert_eq!(socket_address("WS://127.0.0.1:9000/path?x=1").as_deref(), Some("127.0.0.1:9000"));
        assert_eq!(socket_address("wss://[::1]:8443").as_deref(), Some("[::1]:8443"));
        assert_eq!(socket_address("ws://localhost"), None);
        assert_eq!(socket_address("ws://[::1]"), None);
        assert_eq!(socket_address("http://localhost:80"), None);
        assert_eq!(socket_address(""), None);
    }

    #[test]
    fn remote_paths_ignore_trailing_slash() {
        assert!(same_remote_path("/home/u/proj/", "/home/u/proj"));
        assert!(same_remote_path("/", "///"));
        assert!(!same_remote_path("/home/u/proj", "/home/u/project"));
    }

    #[test]
    fn prefix_check_is_byte_based() {
        assert!(may_be_wrapper_response(br#"{"id":"airlock-codex:1","result":{}}"#));
        assert!(!may_be_wrapper_response(br#"{"id":"auth:1","result":{}}"#));
    }
}
