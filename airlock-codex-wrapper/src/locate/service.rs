//! 확장 폴더 이름 해석과 탐색 후보 계산. 파일 I/O 는 하지 않는다.

use std::path::PathBuf;

/// 공식 Codex 확장 폴더 이름 접두어 (`<publisher>.<name>-<version>[-<platform>]`).
pub const EXTENSION_DIR_PREFIX: &str = "openai.chatgpt-";

/// codex CLI 실행 파일 이름(확장자 제외).
pub const CLI_STEM: &str = "codex";

/// VS Code 사용자 데이터 디렉터리 이름 (홈 디렉터리 기준). 확장 폴더 위치를 알려주는 공개 API 가 없어 VS Code 관례를 따른다.
const VSCODE_DATA_DIRS: [&str; 2] = [".vscode", ".vscode-insiders"];

/// VS Code 데이터 디렉터리 아래 확장 폴더 이름.
const EXTENSIONS_DIR_NAME: &str = "extensions";

/// 확장 폴더 이름에서 버전 구간을 나누는 문자.
const NAME_SEPARATOR: char = '-';
const VERSION_SEPARATOR: char = '.';

/// 현재 OS 의 CLI 실행 파일 이름을 반환한다.
pub fn cli_file_name() -> String {
    format!("{}{}", CLI_STEM, std::env::consts::EXE_SUFFIX)
}

/// 확장 폴더를 찾을 위치 목록을 우선순위 순으로 반환한다. 중복은 제거한다.
///
/// 설정 파일의 확장 폴더(airlock 이 공식 확장의 실제 설치 위치로 기록)가 가장 먼저다. VS Code 를 `--extensions-dir` 이나
/// 포터블 모드로 실행하면 확장 폴더가 기본 위치가 아니고 그 위치를 알려주는 환경변수도 없다.
pub fn candidate_roots(config_dirs: &[PathBuf], env_dir: Option<PathBuf>, home: Option<PathBuf>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for dir in config_dirs.iter().filter(|dir| !dir.as_os_str().is_empty())
    {
        if !roots.contains(dir)
        {
            roots.push(dir.clone());
        }
    }
    if let Some(dir) = env_dir.filter(|dir| !dir.as_os_str().is_empty() && !roots.contains(dir))
    {
        roots.push(dir);
    }
    if let Some(home) = home
    {
        for data_dir in VSCODE_DATA_DIRS
        {
            let root = home.join(data_dir).join(EXTENSIONS_DIR_NAME);
            if !roots.contains(&root)
            {
                roots.push(root);
            }
        }
    }
    roots
}

/// 확장 폴더 이름에서 버전을 숫자 목록으로 꺼낸다. 공식 확장 폴더가 아니면 None 을 반환한다.
pub fn extension_version(dir_name: &str) -> Option<Vec<u64>> {
    let rest = dir_name.strip_prefix(EXTENSION_DIR_PREFIX)?;
    let version = rest.split(NAME_SEPARATOR).next()?;
    let parts: Result<Vec<u64>, _> = version.split(VERSION_SEPARATOR).map(str::parse::<u64>).collect();
    parts.ok().filter(|parts| !parts.is_empty())
}

/// 공식 확장 폴더 이름만 골라 버전이 높은 순으로 정렬한다.
pub fn order_by_version(names: Vec<String>) -> Vec<String> {
    let mut versioned: Vec<(Vec<u64>, String)> = names
        .into_iter()
        .filter_map(|name| extension_version(&name).map(|version| (version, name)))
        .collect();
    versioned.sort_by(|left, right| right.cmp(left));
    versioned.into_iter().map(|(_, name)| name).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_parsed_with_platform_suffix() {
        assert_eq!(extension_version("openai.chatgpt-26.803.41515-win32-x64"), Some(vec![26, 803, 41515]));
        assert_eq!(extension_version("openai.chatgpt-0.4.15"), Some(vec![0, 4, 15]));
    }

    #[test]
    fn other_extensions_are_ignored() {
        assert_eq!(extension_version("anthropic.claude-code-2.1.301-win32-x64"), None);
        assert_eq!(extension_version("openai.chatgpt-beta"), None);
    }

    #[test]
    fn newest_version_comes_first() {
        let names = vec![
            String::from("openai.chatgpt-26.90.1-win32-x64"),
            String::from("ms-vscode-remote.remote-ssh-0.128.0"),
            String::from("openai.chatgpt-26.803.41515-win32-x64"),
            String::from("openai.chatgpt-26.803.9-win32-x64"),
        ];
        assert_eq!(
            order_by_version(names),
            vec![
                String::from("openai.chatgpt-26.803.41515-win32-x64"),
                String::from("openai.chatgpt-26.803.9-win32-x64"),
                String::from("openai.chatgpt-26.90.1-win32-x64"),
            ]
        );
    }

    #[test]
    fn env_dir_comes_first_and_duplicates_are_removed() {
        let home = PathBuf::from("home");
        let env_dir = home.join(".vscode").join("extensions");
        let roots = candidate_roots(&[], Some(env_dir.clone()), Some(home.clone()));
        assert_eq!(roots, vec![env_dir, home.join(".vscode-insiders").join("extensions")]);
    }

    #[test]
    fn config_dirs_come_before_env_and_defaults() {
        let home = PathBuf::from("home");
        let portable = PathBuf::from("portable").join("extensions");
        let default_dir = home.join(".vscode").join("extensions");
        let roots = candidate_roots(&[portable.clone(), default_dir.clone(), PathBuf::new()], Some(PathBuf::from("env")), Some(home.clone()));
        assert_eq!(roots, vec![portable, default_dir, PathBuf::from("env"), home.join(".vscode-insiders").join("extensions")]);
    }

    #[test]
    fn empty_env_dir_is_ignored() {
        let roots = candidate_roots(&[], Some(PathBuf::new()), None);
        assert!(roots.is_empty());
    }
}
