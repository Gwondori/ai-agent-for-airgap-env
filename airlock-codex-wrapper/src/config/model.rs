//! 설정 파일 계약.

use std::path::PathBuf;

use serde::Deserialize;

/// 실행 파일 옆 설정 파일의 내용. 모든 필드는 선택이다.
#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WrapperConfig {
    /// 실행할 실제 codex CLI 경로. 없으면 VS Code 확장 폴더에서 찾는다.
    #[serde(default)]
    pub cli_path: Option<PathBuf>,
    /// 공식 Codex 확장을 찾을 VS Code 확장 폴더. 기본 위치보다 먼저 찾는다.
    /// airlock 이 공식 확장의 실제 설치 위치로 기록한다(`--extensions-dir`, 포터블 VS Code 대비).
    #[serde(default)]
    pub extensions_dirs: Vec<PathBuf>,
    /// 로그 디렉터리. 없으면 OS 로컬 데이터 디렉터리 아래를 사용한다.
    #[serde(default)]
    pub log_dir: Option<PathBuf>,
    /// 로그 레벨 (error, warn, info, debug, trace).
    #[serde(default)]
    pub log_level: Option<String>,
}

/// 설정 파일을 읽은 결과.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadState {
    Loaded,
    Missing,
    Failed(String),
}

/// 설정 파일 경로, 내용, 읽기 결과. 읽지 못하면 기본값을 사용한다.
#[derive(Debug, Clone)]
pub struct LoadedConfig {
    pub path: Option<PathBuf>,
    pub config: WrapperConfig,
    pub state: LoadState,
}
