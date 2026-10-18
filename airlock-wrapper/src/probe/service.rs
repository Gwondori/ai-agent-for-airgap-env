//! 호출 정보를 로그용 문자열로 정리한다. 민감 정보는 마스킹한다.

use std::ffi::OsString;
use std::path::Path;

use crate::launch::model::Invocation;

/// 기록 대상 환경변수 이름 접두어.
pub const ENV_PREFIXES: [&str; 4] = ["CLAUDE", "ANTHROPIC", "MCP_", "AIRLOCK"];
/// 값을 마스킹할 환경변수 이름에 포함되는 단어.
pub const SENSITIVE_MARKERS: [&str; 5] = ["TOKEN", "KEY", "SECRET", "PASSWORD", "AUTH"];

const MASK: &str = "***";

/// 환경변수 이름이 민감 정보로 보이는지 확인한다.
pub fn is_sensitive(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    SENSITIVE_MARKERS.iter().any(|marker| upper.contains(marker))
}

/// 기록 대상 환경변수만 골라 이름순으로 정렬하고, 민감한 값은 마스킹한다.
pub fn select_env(vars: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    let mut selected: Vec<(String, String)> = vars
        .filter(|(name, _)| ENV_PREFIXES.iter().any(|prefix| name.to_ascii_uppercase().starts_with(prefix)))
        .map(|(name, value)| {
            let shown = if is_sensitive(&name) { String::from(MASK) } else { value };
            (name, shown)
        })
        .collect();
    selected.sort();
    selected
}

/// 인자 목록을 인덱스가 붙은 문자열로 변환한다.
pub fn describe_args(args: &[OsString]) -> Vec<String> {
    args.iter().enumerate().map(|(index, arg)| format!("  [{}] {}", index, arg.to_string_lossy())).collect()
}

/// 호출 정보를 로그에 기록한다.
pub fn report(invocation: &Invocation, cwd: Option<&Path>, env: Vec<(String, String)>) {
    log::info!("==== invocation kind={:?} ====", invocation.kind);
    match &invocation.cli_path
    {
        Some(path) => log::info!("cli_path(from argv[1]) = {}", path.display()),
        None => log::info!("cli_path = <none, PATH lookup>"),
    }
    match cwd
    {
        Some(path) => log::info!("cwd = {}", path.display()),
        None => log::info!("cwd = <unavailable>"),
    }
    log::info!("cli_args ({}):", invocation.cli_args.len());
    for line in describe_args(&invocation.cli_args)
    {
        log::info!("{}", line);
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
        let env = select_env(vec![pair("ANTHROPIC_API_KEY", "sk-ant-xxx"), pair("CLAUDE_CODE_ENTRYPOINT", "claude-vscode")].into_iter());
        assert_eq!(env, vec![pair("ANTHROPIC_API_KEY", MASK), pair("CLAUDE_CODE_ENTRYPOINT", "claude-vscode")]);
    }

    #[test]
    fn unrelated_env_is_dropped() {
        let env = select_env(vec![pair("HOME", "/Users/x"), pair("MCP_CONNECTION_NONBLOCKING", "true")].into_iter());
        assert_eq!(env, vec![pair("MCP_CONNECTION_NONBLOCKING", "true")]);
    }

    #[test]
    fn args_are_indexed() {
        let lines = describe_args(&[OsString::from("--model"), OsString::from("opus")]);
        assert_eq!(lines, vec![String::from("  [0] --model"), String::from("  [1] opus")]);
    }
}
