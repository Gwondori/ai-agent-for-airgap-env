//! argv 해석 로직. 순수 함수로만 구성하여 파일시스템 없이 테스트한다.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use super::model::{Invocation, InvocationKind};

/// CLI 실행 파일의 확장자를 제외한 이름.
pub const CLI_STEM: &str = "claude";

const STREAM_JSON: &str = "stream-json";
const SESSION_FLAGS: [&str; 2] = ["--input-format", "--output-format"];

/// 경로의 파일명이 CLI 실행 파일 이름과 일치하는지 확인한다.
pub fn has_cli_stem(path: &Path) -> bool {
    path.file_stem()
        .and_then(OsStr::to_str)
        .map(|stem| stem.eq_ignore_ascii_case(CLI_STEM))
        .unwrap_or(false)
}

fn is_session_flag(arg: &str, next: Option<&str>) -> bool {
    for flag in SESSION_FLAGS
    {
        if arg == flag && next == Some(STREAM_JSON)
        {
            return true;
        }
        if let Some(value) = arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('='))
        {
            if value == STREAM_JSON
            {
                return true;
            }
        }
    }
    false
}

/// 인자 목록으로 호출 종류를 판별한다.
pub fn classify(args: &[OsString]) -> InvocationKind {
    for (index, arg) in args.iter().enumerate()
    {
        let current = match arg.to_str()
        {
            Some(value) => value,
            None => continue,
        };
        let next = args.get(index + 1).and_then(|value| value.to_str());
        if is_session_flag(current, next)
        {
            return InvocationKind::Session;
        }
    }
    InvocationKind::Subcommand
}

/// wrapper 의 argv 전체(argv[0] 포함)를 해석한다.
///
/// 공식 확장은 번들 CLI 를 찾은 경우에만 그 경로를 첫 인자로 넘기므로,
/// 첫 인자가 실제 CLI 파일일 때만 CLI 경로로 취급한다.
pub fn parse_invocation(argv: &[OsString], is_file: impl Fn(&Path) -> bool) -> Invocation {
    let rest: &[OsString] = argv.get(1..).unwrap_or(&[]);
    let (cli_path, cli_args) = match rest.first()
    {
        Some(first) if has_cli_stem(Path::new(first)) && is_file(Path::new(first)) => (Some(PathBuf::from(first)), rest[1..].to_vec()),
        _ => (None, rest.to_vec()),
    };
    let kind = classify(&cli_args);
    Invocation { cli_path, cli_args, kind }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_args(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    #[test]
    fn bundled_cli_path_is_extracted() {
        let argv = os_args(&["airlock-wrapper", "/ext/resources/native-binaries/darwin-arm64/claude", "--output-format", "stream-json"]);
        let invocation = parse_invocation(&argv, |_| true);
        assert_eq!(invocation.cli_path, Some(PathBuf::from("/ext/resources/native-binaries/darwin-arm64/claude")));
        assert_eq!(invocation.cli_args, os_args(&["--output-format", "stream-json"]));
        assert_eq!(invocation.kind, InvocationKind::Session);
    }

    #[test]
    fn windows_exe_name_is_recognized() {
        assert!(has_cli_stem(Path::new("claude.exe")));
        assert!(has_cli_stem(Path::new("Claude.EXE")));
        assert!(!has_cli_stem(Path::new("claude-helper.exe")));
    }

    #[test]
    fn missing_cli_path_keeps_all_args() {
        let argv = os_args(&["airlock-wrapper", "auth", "status", "--json"]);
        let invocation = parse_invocation(&argv, |_| true);
        assert_eq!(invocation.cli_path, None);
        assert_eq!(invocation.cli_args, os_args(&["auth", "status", "--json"]));
        assert_eq!(invocation.kind, InvocationKind::Subcommand);
    }

    #[test]
    fn nonexistent_cli_path_is_not_trusted() {
        let argv = os_args(&["airlock-wrapper", "/missing/claude", "auth", "status"]);
        let invocation = parse_invocation(&argv, |_| false);
        assert_eq!(invocation.cli_path, None);
        assert_eq!(invocation.cli_args.len(), 3);
    }

    #[test]
    fn equals_form_is_detected_as_session() {
        assert_eq!(classify(&os_args(&["--input-format=stream-json"])), InvocationKind::Session);
        assert_eq!(classify(&os_args(&["--output-format", "json"])), InvocationKind::Subcommand);
    }

    #[test]
    fn empty_argv_is_handled() {
        let invocation = parse_invocation(&[], |_| true);
        assert_eq!(invocation.cli_path, None);
        assert!(invocation.cli_args.is_empty());
    }
}
