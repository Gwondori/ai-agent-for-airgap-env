//! 세션 메타데이터 계약. airlock 확장이 같은 형식으로 기록한다.

use std::fmt;
use std::path::PathBuf;

use serde::Deserialize;

use crate::core::mask;

/// 메타데이터 형식 버전. 필드를 바꾸면 airlock 확장과 함께 올린다.
pub const SESSION_METADATA_VERSION: u32 = 1;

/// shadow 디렉터리 옆에 기록되는 세션 메타데이터.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionMetadata {
    pub version: u32,
    /// 공식 확장이 작업 폴더로 넘기는 로컬 shadow 디렉터리.
    pub shadow_path: PathBuf,
    /// VS Code 원격 authority (예: `ssh-remote+host`). 기록용이다.
    pub remote_authority: String,
    /// 원격 프로젝트 경로. 원격 환경의 작업 폴더로 쓴다.
    pub remote_path: String,
    /// app-server 에 등록할 원격 환경 id.
    pub environment_id: String,
    /// 원격 exec-server 에 접속할 WebSocket 주소. 비어 있으면 airlock 이 아직 준비 중이다.
    pub exec_server_url: String,
    /// exec-server 접속 토큰. 없으면 인증 없이 접속한다.
    #[serde(default)]
    pub auth_bearer_token: Option<String>,
}

impl SessionMetadata {
    /// exec-server 접속 주소가 채워졌는지 확인한다.
    pub fn is_ready(&self) -> bool {
        !self.exec_server_url.trim().is_empty()
    }
}

impl fmt::Debug for SessionMetadata {
    /// 로그에 남을 수 있으므로 토큰은 가린다.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SessionMetadata")
            .field("version", &self.version)
            .field("shadow_path", &self.shadow_path)
            .field("remote_authority", &self.remote_authority)
            .field("remote_path", &self.remote_path)
            .field("environment_id", &self.environment_id)
            .field("exec_server_url", &self.exec_server_url)
            .field("auth_bearer_token", &self.auth_bearer_token.as_ref().map(|_| mask::MASK))
            .finish()
    }
}
