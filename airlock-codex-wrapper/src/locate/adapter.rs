//! CLI 탐색 파일시스템 어댑터.

use std::path::{Path, PathBuf};

use super::model::{CliSource, ResolvedCli};
use super::service;

/// VS Code 가 확장 폴더 위치로 사용하는 환경변수 이름.
pub const EXTENSIONS_DIR_ENV: &str = "VSCODE_EXTENSIONS";

/// 확장 폴더 안에서 CLI 를 찾을 최대 깊이. 번들 CLI 는 확장 루트에서 몇 단계 아래에 있다.
const MAX_SEARCH_DEPTH: usize = 5;

/// 탐색하지 않는 디렉터리 이름. 파일이 많고 번들 CLI 가 들어 있지 않다.
const SKIP_DIRS: [&str; 1] = ["node_modules"];

/// 실행할 CLI 를 결정한다.
///
/// 설정 파일 경로가 실제 파일이면 그대로 쓰고, 아니면 경고를 남기고 확장 폴더를 탐색한다.
/// 확장 폴더는 설정 파일의 extensionsDirs, VSCODE_EXTENSIONS, 기본 위치 순으로 찾는다.
/// wrapper 자신은 후보에서 제외한다. 복사본 이름이 `codex` 여도 자기 자신을 다시 실행하지 않도록 한다.
pub fn resolve_cli(config_cli: Option<&Path>, config_dirs: &[PathBuf], own_exe: Option<&Path>) -> Result<ResolvedCli, String> {
    if let Some(path) = config_cli.filter(|path| !path.as_os_str().is_empty())
    {
        if path.is_file() && !is_same_file(path, own_exe)
        {
            return Ok(ResolvedCli { path: path.to_path_buf(), source: CliSource::ConfigFile });
        }
        log::warn!("config cliPath={} is not a usable file; falling back to extension scan", path.display());
    }

    let roots = service::candidate_roots(config_dirs, std::env::var_os(EXTENSIONS_DIR_ENV).map(PathBuf::from), dirs::home_dir());
    for root in &roots
    {
        if let Some(path) = find_in_root(root, own_exe)
        {
            return Ok(ResolvedCli { path, source: CliSource::ExtensionScan });
        }
    }
    let searched: Vec<String> = roots.iter().map(|root| root.display().to_string()).collect();
    Err(format!("{} not found; searched [{}]. Set cliPath or extensionsDirs in the config file", service::cli_file_name(), searched.join(", ")))
}

/// 확장 루트 아래에서 버전이 높은 공식 확장부터 CLI 를 찾는다.
fn find_in_root(root: &Path, own_exe: Option<&Path>) -> Option<PathBuf> {
    let entries = std::fs::read_dir(root).ok()?;
    let names: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    let file_name = service::cli_file_name();
    for name in service::order_by_version(names)
    {
        let dir = root.join(&name);
        log::debug!("searching {} in {}", file_name, dir.display());
        if let Some(path) = search_file(&dir, &file_name, MAX_SEARCH_DEPTH, own_exe)
        {
            return Some(path);
        }
    }
    None
}

/// 디렉터리를 깊이 제한을 두고 찾는다. 같은 단계의 파일을 하위 디렉터리보다 먼저 확인한다.
fn search_file(dir: &Path, file_name: &str, depth: usize, own_exe: Option<&Path>) -> Option<PathBuf> {
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(dir).ok()?.filter_map(Result::ok).collect();
    for entry in &entries
    {
        let path = entry.path();
        let is_file = entry.file_type().map(|kind| kind.is_file()).unwrap_or(false);
        if is_file && entry.file_name() == file_name && !is_same_file(&path, own_exe)
        {
            return Some(path);
        }
    }
    if depth == 0
    {
        return None;
    }
    for entry in &entries
    {
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        let skipped = SKIP_DIRS.iter().any(|skip| entry.file_name() == *skip);
        if is_dir && !skipped
        {
            if let Some(path) = search_file(&entry.path(), file_name, depth - 1, own_exe)
            {
                return Some(path);
            }
        }
    }
    None
}

/// 두 경로가 같은 파일인지 정규화한 경로로 비교한다. 정규화에 실패하면 다른 파일로 본다.
fn is_same_file(path: &Path, other: Option<&Path>) -> bool {
    let Some(other) = other else {
        return false;
    };
    match (std::fs::canonicalize(path), std::fs::canonicalize(other))
    {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::testing::{scratch_dir, write_file};

    #[test]
    fn newest_extension_cli_is_found() {
        let root = scratch_dir("scan");
        let file_name = service::cli_file_name();
        let old_cli = root.join("openai.chatgpt-1.0.0-win32-x64").join("bin").join("windows-x86_64").join(&file_name);
        let new_cli = root.join("openai.chatgpt-1.2.0-win32-x64").join("bin").join("windows-x86_64").join(&file_name);
        write_file(&old_cli, "");
        write_file(&new_cli, "");
        write_file(&root.join("openai.chatgpt-1.2.0-win32-x64").join("node_modules").join(&file_name), "");
        assert_eq!(find_in_root(&root, None), Some(new_cli));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn own_exe_is_skipped() {
        let root = scratch_dir("self");
        let file_name = service::cli_file_name();
        let own = root.join("openai.chatgpt-1.0.0").join(&file_name);
        write_file(&own, "");
        assert_eq!(find_in_root(&root, Some(&own)), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn existing_config_path_is_used() {
        let root = scratch_dir("config");
        let cli = root.join("custom").join(service::cli_file_name());
        write_file(&cli, "");
        let resolved = resolve_cli(Some(&cli), &[], None).expect("resolve");
        assert_eq!(resolved, ResolvedCli { path: cli, source: CliSource::ConfigFile });
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn configured_extensions_dir_is_searched() {
        let root = scratch_dir("extensions-dir");
        let cli = root.join("openai.chatgpt-26.1021.22027-win32-x64").join("bin").join(service::cli_file_name());
        write_file(&cli, "");
        let resolved = resolve_cli(None, &[root.clone()], None).expect("resolve");
        assert_eq!(resolved, ResolvedCli { path: cli, source: CliSource::ExtensionScan });
        let _ = std::fs::remove_dir_all(&root);
    }
}
