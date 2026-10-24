//! 호출 정보를 로그용 문자열로 정리한다. 민감 정보는 마스킹한다.

use std::ffi::OsString;
use std::path::Path;

use crate::core::mask;

/// 기록 대상 환경변수 이름 접두어.
pub const ENV_PREFIXES: [&str; 5] = ["CODEX", "OPENAI", "VSCODE", "AIRLOCK", "RUST_LOG"];

/// 기록 대상 환경변수만 골라 이름순으로 정렬하고, 민감한 값은 마스킹한다.
pub fn select_env(vars: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut selected: Vec<(String, String)> = vars
        .filter(|(name, _)| ENV_PREFIXES.iter().any(|prefix| name.to_ascii_uppercase().starts_with(prefix)))
        .map(|(name, value)| {
            let shown = if mask::is_sensitive_name(&name) { String::from(mask::MASK) } else { mask::mask_text(&value) };
            (name, shown)
        })
        .collect();
    selected.sort();
    selected
}

/// 인자 목록을 인덱스가 붙은 문자열로 변환한다. 토큰 형태의 인자는 가린다.
pub fn describe_args(args: &[OsString]) -> Vec<String> {
    args.iter().enumerate().map(|(index, arg)| format!("  [{}] {}", index, mask::mask_text(&arg.to_string_lossy()))).collect()
}

/// 호출 정보를 로그에 기록한다.
pub fn report(argv: &[OsString], cwd: Option<&Path>, env: Vec<(String, String)>) {
    log::info!("==== invocation ====");
    log::info!("argv ({}):", argv.len());
    for line in describe_args(argv)
    {
        log::info!("{}", line);
    }
    match cwd
    {
        Some(path) => log::info!("cwd = {}", path.display()),
        None => log::info!("cwd = <unavailable>"),
    }
    log::info!("env ({}):", env.len());
    for (name, value) in env
    {
        log::info!("  {}={}", name, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(name: &str, value: &str) -> (String, String) {
        (String::from(name), String::from(value))
    }

    #[test]
    fn sensitive_values_are_masked() {
        let env = select_env(vec![pair("OPENAI_API_KEY", "sk-xxx"), pair("CODEX_HOME", "/home/u/.codex")].into_iter());
        assert_eq!(env, vec![pair("CODEX_HOME", "/home/u/.codex"), pair("OPENAI_API_KEY", mask::MASK)]);
    }

    #[test]
    fn unrelated_env_is_dropped() {
        let env = select_env(vec![pair("HOME", "/Users/x"), pair("VSCODE_PID", "1234")].into_iter());
        assert_eq!(env, vec![pair("VSCODE_PID", "1234")]);
    }

    #[test]
    fn args_are_indexed() {
        let lines = describe_args(&[OsString::from("app-server"), OsString::from("--analytics-default-enabled")]);
        assert_eq!(lines, vec![String::from("  [0] app-server"), String::from("  [1] --analytics-default-enabled")]);
    }
}
