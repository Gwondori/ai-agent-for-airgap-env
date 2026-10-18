//! 파일 전용 로거.
//!
//! wrapper 의 stdout/stderr 는 공식 확장과 CLI 간 통신 채널이므로
//! 로그는 반드시 파일로만 기록한다.

use std::path::PathBuf;
use std::time::SystemTime;

use log::LevelFilter;

/// 로그 디렉터리 경로를 덮어쓰는 환경변수 이름.
pub const LOG_DIR_ENV: &str = "AIRLOCK_LOG_DIR";
/// 로그 레벨을 지정하는 환경변수 이름.
pub const LOG_LEVEL_ENV: &str = "AIRLOCK_LOG_LEVEL";

const APP_DIR_NAME: &str = "airlock";
const LOGS_DIR_NAME: &str = "logs";
const LOG_FILE_NAME: &str = "wrapper.log";
const DEFAULT_LEVEL: LevelFilter = LevelFilter::Info;

/// 로그 디렉터리를 결정한다. 환경변수가 우선이며, 없으면 OS 의 로컬 데이터 디렉터리를 사용한다.
pub fn resolve_log_dir(override_dir: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = override_dir
    {
        if !dir.as_os_str().is_empty()
        {
            return Some(dir);
        }
    }
    dirs::data_local_dir().map(|base| base.join(APP_DIR_NAME).join(LOGS_DIR_NAME))
}

/// 문자열을 로그 레벨로 변환한다. 해석할 수 없으면 기본 레벨을 반환한다.
pub fn parse_level(raw: Option<&str>) -> LevelFilter {
    match raw.map(|value| value.trim().to_ascii_lowercase())
    {
        Some(value) => value.parse::<LevelFilter>().unwrap_or(DEFAULT_LEVEL),
        None => DEFAULT_LEVEL,
    }
}

/// 로거를 초기화하고 로그 파일 경로를 반환한다.
pub fn init() -> Result<PathBuf, String> {
    let override_dir = std::env::var_os(LOG_DIR_ENV).map(PathBuf::from);
    let dir = resolve_log_dir(override_dir).ok_or_else(|| String::from("log directory could not be resolved"))?;
    std::fs::create_dir_all(&dir).map_err(|err| format!("failed to create {}: {}", dir.display(), err))?;

    let file_path = dir.join(LOG_FILE_NAME);
    let file = fern::log_file(&file_path).map_err(|err| format!("failed to open {}: {}", file_path.display(), err))?;
    let level = parse_level(std::env::var(LOG_LEVEL_ENV).ok().as_deref());
    let pid = std::process::id();

    fern::Dispatch::new()
        .format(move |out, message, record| {
            out.finish(format_args!(
                "[{} {:<5} pid={}] {}",
                humantime::format_rfc3339_millis(SystemTime::now()),
                record.level(),
                pid,
                message
            ))
        })
        .level(level)
        .chain(file)
        .apply()
        .map_err(|err| format!("failed to install logger: {}", err))?;

    Ok(file_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_dir_takes_precedence() {
        let dir = PathBuf::from("custom-log-dir");
        assert_eq!(resolve_log_dir(Some(dir.clone())), Some(dir));
    }

    #[test]
    fn empty_override_falls_back_to_os_dir() {
        let resolved = resolve_log_dir(Some(PathBuf::new()));
        assert_eq!(resolved, dirs::data_local_dir().map(|base| base.join(APP_DIR_NAME).join(LOGS_DIR_NAME)));
    }

    #[test]
    fn level_parsing_is_lenient() {
        assert_eq!(parse_level(Some(" DEBUG ")), LevelFilter::Debug);
        assert_eq!(parse_level(Some("bogus")), DEFAULT_LEVEL);
        assert_eq!(parse_level(None), DEFAULT_LEVEL);
    }
}
