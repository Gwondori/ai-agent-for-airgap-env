//! 바꿔치기에 쓰는 타입.

use crate::session::model::SessionMetadata;

/// wrapper 가 직접 보내는 요청의 id 접두어. 공식 확장의 요청 id 와 겹치지 않게 한다.
pub const WRAPPER_REQUEST_PREFIX: &str = "airlock-codex:";

/// wrapper 가 직접 보낸 요청에 대한 CLI 응답.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WrapperResponse {
    pub id: String,
    /// 오류 응답이면 오류 내용.
    pub error: Option<String>,
}

/// app-server 에 등록한 원격 환경의 접속 정보. 바뀌면 다시 등록한다.
#[derive(Clone, PartialEq, Eq)]
pub struct RegisteredEnvironment {
    pub environment_id: String,
    pub exec_server_url: String,
    pub auth_bearer_token: Option<String>,
}

impl From<&SessionMetadata> for RegisteredEnvironment {
    fn from(session: &SessionMetadata) -> Self {
        Self { environment_id: session.environment_id.clone(), exec_server_url: session.exec_server_url.clone(), auth_bearer_token: session.auth_bearer_token.clone() }
    }
}
