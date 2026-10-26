//! 설정 파일 경로 계산과 내용 해석. 파일 I/O 는 하지 않는다.

use std::path::{Path, PathBuf};

use super::model::WrapperConfig;

/// 설정 파일 확장자.
const CONFIG_EXTENSION: &str = "json";

/// UTF-8 BOM. Windows 메모장 등으로 저장하면 붙을 수 있다.
const UTF8_BOM: char = '\u{feff}';

/// 실행 파일과 같은 디렉터리, 같은 이름의 설정 파일 경로를 반환한다.
/// 실행 파일 이름을 바꿔도 설정 파일 이름이 따라가도록 이름을 고정하지 않는다.
pub fn config_path_for(exe: &Path) -> Option<PathBuf> {
    let stem = exe.file_stem()?;
    let mut name = stem.to_os_string();
    name.push(".");
    name.push(CONFIG_EXTENSION);
    Some(exe.with_file_name(name))
}

/// 설정 파일 내용을 해석한다. 앞쪽 BOM 은 무시한다.
pub fn parse(text: &str) -> Result<WrapperConfig, String> {
    let body = text.trim_start_matches(UTF8_BOM);
    if body.trim().is_empty()
    {
        return Ok(WrapperConfig::default());
    }
    serde_json::from_str(body).map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_path_follows_exe_name() {
        let exe = Path::new("bin").join(format!("airlock-codex-wrapper{}", std::env::consts::EXE_SUFFIX));
        assert_eq!(config_path_for(&exe), Some(Path::new("bin").join("airlock-codex-wrapper.json")));
    }

    #[test]
    fn full_config_is_parsed() {
        let config = parse(r#"{ "cliPath": "C:\\codex\\codex.exe", "logDir": "D:\\logs", "logLevel": "debug" }"#).expect("parse");
        assert_eq!(config.cli_path, Some(PathBuf::from("C:\\codex\\codex.exe")));
        assert_eq!(config.log_dir, Some(PathBuf::from("D:\\logs")));
        assert_eq!(config.log_level.as_deref(), Some("debug"));
    }

    #[test]
    fn extensions_dirs_are_parsed_and_default_to_empty() {
        let config = parse(r#"{ "extensionsDirs": ["D:\\VSCode\\data\\extensions", "C:\\Users\\me\\.vscode\\extensions"] }"#).expect("parse");
        assert_eq!(config.extensions_dirs, vec![PathBuf::from("D:\\VSCode\\data\\extensions"), PathBuf::from("C:\\Users\\me\\.vscode\\extensions")]);
        assert!(parse("{}").expect("parse").extensions_dirs.is_empty());
    }

    #[test]
    fn bom_and_empty_content_are_accepted() {
        assert_eq!(parse("\u{feff}{}").expect("parse"), WrapperConfig::default());
        assert_eq!(parse("  \n").expect("parse"), WrapperConfig::default());
    }

    #[test]
    fn unknown_field_is_rejected() {
        assert!(parse(r#"{ "cliPth": "x" }"#).is_err());
    }
}
