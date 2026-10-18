//! airlock 확장이 기록하는 세션 메타데이터 모델. 다른 레이어에 의존하지 않는다.

use serde::Deserialize;

/// airlock 확장이 shadow 디렉터리 옆에 기록하는 세션 메타데이터.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadata {
    pub version: u32,
    /// shadow 디렉터리 경로. wrapper 의 cwd 와 같은 디렉터리인지 확인하는 데 사용한다.
    pub shadow_path: String,
    pub remote_authority: String,
    /// 원격 프로젝트의 POSIX 경로.
    pub remote_path: String,
    /// 제거할 --add-dir 값. 공식 확장이 넘기는 원격 폴더 fsPath 와 같은 문자열이다.
    #[serde(default)]
    pub drop_add_dirs: Vec<String>,
    /// --disallowedTools 로 차단할 툴 이름.
    #[serde(default)]
    pub disallowed_tools: Vec<String>,
    /// --append-system-prompt 로 덧붙일 문장.
    #[serde(default)]
    pub append_system_prompt: String,
    /// --mcp-config 로 넘길 MCP 설정 파일 경로. 접속 토큰이 인자와 로그에 남지 않도록 파일로 전달한다.
    #[serde(default)]
    pub mcp_config_path: String,
}
