//! CLI 탐색 결과.

use std::path::PathBuf;

/// CLI 경로를 얻은 방법.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CliSource {
    ConfigFile,
    ExtensionScan,
}

/// 실행할 CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCli {
    pub path: PathBuf,
    pub source: CliSource,
}
