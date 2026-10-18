//! 세션 인자 보정 로직. 순수 함수로만 구성하여 파일시스템 없이 테스트한다.

use std::ffi::OsString;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};

use super::model::{SessionMarker, SessionMetadata};

/// wrapper 가 해석할 수 있는 메타데이터 형식 버전.
pub const SUPPORTED_VERSION: u32 = 1;
/// 세션 표시 파일 형식 버전.
pub const MARKER_VERSION: u32 = 1;

const METADATA_EXTENSION: &str = "json";
const MARKER_EXTENSION: &str = "session.json";
const ADD_DIR_FLAG: &str = "--add-dir";
const DISALLOWED_TOOLS_FLAGS: [&str; 2] = ["--disallowedTools", "--disallowed-tools"];
const TOOLS_FLAG: &str = "--tools";
const APPEND_SYSTEM_PROMPT_FLAG: &str = "--append-system-prompt";
const MCP_CONFIG_FLAG: &str = "--mcp-config";
const TOOL_SEPARATOR: &str = ",";
const PROMPT_SEPARATOR: &str = "\n\n";
const FLAG_PREFIX: char = '-';
const MCP_SERVERS_KEY: &str = "mcpServers";
const MCP_URL_KEY: &str = "url";
const HTTP_SCHEME_PREFIX: &str = "http://";
const LOOPBACK_IPV4: &str = "127.0.0.1";
const LOOPBACK_NAME: &str = "localhost";

/// 플래그가 인자에 쓰인 형태.
enum FlagForm<'a> {
    /// `--flag value` 처럼 값이 다음 인자로 오는 형태.
    Separate,
    /// `--flag=value` 처럼 값이 같은 인자에 붙은 형태.
    Joined(&'a str),
}

fn match_flag<'a>(arg: &'a str, flag: &str) -> Option<FlagForm<'a>> {
    if arg == flag
    {
        return Some(FlagForm::Separate);
    }
    arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('=')).map(FlagForm::Joined)
}

fn is_flag(arg: &OsString) -> bool {
    arg.to_str().map(|text| text.starts_with(FLAG_PREFIX)).unwrap_or(false)
}

fn sibling_path(cwd: &Path, extension: &str) -> Option<PathBuf> {
    let mut file_name = cwd.file_name()?.to_os_string();
    file_name.push(".");
    file_name.push(extension);
    Some(cwd.parent()?.join(file_name))
}

/// shadow 디렉터리(cwd)에 대응하는 메타데이터 파일 경로를 반환한다. shadow 옆의 `<디렉터리명>.json` 이다.
pub fn metadata_path(cwd: &Path) -> Option<PathBuf> {
    sibling_path(cwd, METADATA_EXTENSION)
}

/// shadow 디렉터리(cwd)에 대응하는 세션 표시 파일 경로를 반환한다. shadow 옆의 `<디렉터리명>.session.json` 이다.
pub fn marker_path(cwd: &Path) -> Option<PathBuf> {
    sibling_path(cwd, MARKER_EXTENSION)
}

/// 세션 표시를 만든다.
pub fn build_marker(cli: &Path, final_args: &[OsString], pid: u32, started_at: String) -> SessionMarker {
    SessionMarker {
        version: MARKER_VERSION,
        cli_path: cli.to_string_lossy().into_owned(),
        final_args: final_args.iter().map(|arg| arg.to_string_lossy().into_owned()).collect(),
        pid,
        started_at,
    }
}

/// 메타데이터 JSON 을 해석한다. 지원하지 않는 버전이면 오류를 반환한다.
pub fn parse_metadata(text: &str) -> Result<SessionMetadata, String> {
    let metadata: SessionMetadata = serde_json::from_str(text).map_err(|err| format!("invalid metadata: {}", err))?;
    if metadata.version != SUPPORTED_VERSION
    {
        return Err(format!("unsupported metadata version {}", metadata.version));
    }
    Ok(metadata)
}

/// `http://host:port/...` 형태의 URL 이 루프백 주소이면 소켓 주소로 변환한다.
fn loopback_address(url: &str) -> Option<SocketAddr> {
    let authority = url.strip_prefix(HTTP_SCHEME_PREFIX)?.split('/').next()?;
    let (host, port) = authority.rsplit_once(':')?;
    if host != LOOPBACK_IPV4 && host != LOOPBACK_NAME
    {
        return None;
    }
    format!("{}:{}", LOOPBACK_IPV4, port).parse().ok()
}

/// MCP 설정 JSON 에서 루프백 HTTP 서버 주소 목록을 추출한다. 해석할 수 없으면 빈 목록을 반환한다.
pub fn loopback_endpoints(config_text: &str) -> Vec<SocketAddr> {
    let config: serde_json::Value = match serde_json::from_str(config_text)
    {
        Ok(value) => value,
        Err(_) => return Vec::new(),
    };
    match config.get(MCP_SERVERS_KEY).and_then(|servers| servers.as_object())
    {
        Some(servers) => servers.values().filter_map(|server| server.get(MCP_URL_KEY)?.as_str()).filter_map(loopback_address).collect(),
        None => Vec::new(),
    }
}

/// 지정된 --add-dir 값을 제거한다. 분리형에서 값이 모두 제거되면 플래그도 제거한다.
pub fn drop_add_dirs(args: &[OsString], drop: &[String]) -> Vec<OsString> {
    let is_dropped = |value: &OsString| value.to_str().map(|text| drop.iter().any(|item| item == text)).unwrap_or(false);
    let mut result = Vec::with_capacity(args.len());
    let mut index = 0;
    while index < args.len()
    {
        let arg = &args[index];
        match arg.to_str().and_then(|text| match_flag(text, ADD_DIR_FLAG))
        {
            Some(FlagForm::Joined(value)) =>
            {
                if !drop.iter().any(|item| item == value)
                {
                    result.push(arg.clone());
                }
                index += 1;
            }
            Some(FlagForm::Separate) =>
            {
                let values: Vec<&OsString> = args[index + 1..].iter().take_while(|value| !is_flag(value)).collect();
                let kept: Vec<OsString> = values.iter().filter(|value| !is_dropped(value)).map(|value| (*value).clone()).collect();
                if !kept.is_empty()
                {
                    result.push(arg.clone());
                    result.extend(kept);
                }
                index += 1 + values.len();
            }
            None =>
            {
                result.push(arg.clone());
                index += 1;
            }
        }
    }
    result
}

/// 인자에 --disallowedTools 가 이미 있는지 확인한다.
pub fn has_disallowed_tools(args: &[OsString]) -> bool {
    args.iter().filter_map(|arg| arg.to_str()).any(|text| DISALLOWED_TOOLS_FLAGS.iter().any(|flag| match_flag(text, flag).is_some()))
}

/// 인자에 --tools 가 이미 있는지 확인한다. 공식 확장은 현재 넘기지 않지만, 넘기기 시작하면 airlock 허용 목록과 겹친다.
pub fn has_tools(args: &[OsString]) -> bool {
    args.iter().filter_map(|arg| arg.to_str()).any(|text| match_flag(text, TOOLS_FLAG).is_some())
}

/// --append-system-prompt 를 추가한다. 이미 있으면 기존 문장 뒤에 이어 붙인다.
fn with_system_prompt(mut args: Vec<OsString>, prompt: &str) -> Vec<OsString> {
    for index in 0..args.len()
    {
        let text = match args[index].to_str()
        {
            Some(value) => value.to_owned(),
            None => continue,
        };
        match match_flag(&text, APPEND_SYSTEM_PROMPT_FLAG)
        {
            Some(FlagForm::Joined(existing)) =>
            {
                args[index] = OsString::from(format!("{}={}{}{}", APPEND_SYSTEM_PROMPT_FLAG, existing, PROMPT_SEPARATOR, prompt));
                return args;
            }
            Some(FlagForm::Separate) if index + 1 < args.len() =>
            {
                let mut merged = args[index + 1].clone();
                merged.push(PROMPT_SEPARATOR);
                merged.push(prompt);
                args[index + 1] = merged;
                return args;
            }
            _ => {}
        }
    }
    args.push(OsString::from(format!("{}={}", APPEND_SYSTEM_PROMPT_FLAG, prompt)));
    args
}

/// airlock 세션 인자를 만든다. 원격 --add-dir 를 제거하고 내장 툴 허용 목록, 툴 차단, MCP 설정, 시스템 프롬프트를 덧붙인다.
///
/// 덧붙이는 플래그는 `--flag=value` 형태로 끝에 둔다. 가변 인자 플래그 뒤에 와도 값으로 흡수되지 않는다.
pub fn inject(args: &[OsString], metadata: &SessionMetadata) -> Vec<OsString> {
    let mut result = drop_add_dirs(args, &metadata.drop_add_dirs);
    if let Some(tools) = &metadata.builtin_tools
    {
        result.push(OsString::from(format!("{}={}", TOOLS_FLAG, tools.join(TOOL_SEPARATOR))));
    }
    if !metadata.disallowed_tools.is_empty()
    {
        result.push(OsString::from(format!("{}={}", DISALLOWED_TOOLS_FLAGS[0], metadata.disallowed_tools.join(TOOL_SEPARATOR))));
    }
    if !metadata.mcp_config_path.is_empty()
    {
        result.push(OsString::from(format!("{}={}", MCP_CONFIG_FLAG, metadata.mcp_config_path)));
    }
    if !metadata.append_system_prompt.is_empty()
    {
        result = with_system_prompt(result, &metadata.append_system_prompt);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_args(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    fn metadata() -> SessionMetadata {
        SessionMetadata {
            version: SUPPORTED_VERSION,
            shadow_path: String::from("/storage/shadows/abc"),
            remote_authority: String::from("ssh-remote+host"),
            remote_path: String::from("/home/user/proj"),
            drop_add_dirs: vec![String::from("/home/user/proj")],
            disallowed_tools: vec![String::from("Bash"), String::from("Read")],
            append_system_prompt: String::from("remote project"),
            mcp_config_path: String::new(),
            builtin_tools: None,
        }
    }

    #[test]
    fn metadata_path_is_sibling_json() {
        assert_eq!(metadata_path(Path::new("/storage/shadows/abc")), Some(PathBuf::from("/storage/shadows/abc.json")));
        assert_eq!(metadata_path(Path::new("/")), None);
    }

    #[test]
    fn marker_is_a_sibling_session_json_with_camel_case_fields() {
        assert_eq!(marker_path(Path::new("/storage/shadows/abc")), Some(PathBuf::from("/storage/shadows/abc.session.json")));
        let marker = build_marker(Path::new("/ext/claude"), &os_args(&["--verbose", "--tools=Task"]), 42, String::from("2026-01-01T00:00:00.000Z"));
        let json = serde_json::to_value(&marker).expect("serialize");
        assert_eq!(json["version"], 1);
        assert_eq!(json["cliPath"], "/ext/claude");
        assert_eq!(json["finalArgs"][1], "--tools=Task");
        assert_eq!(json["pid"], 42);
        assert_eq!(json["startedAt"], "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn metadata_is_parsed_from_camel_case_json() {
        let text = r#"{"version":1,"shadowPath":"/s/abc","remoteAuthority":"ssh-remote+host","remotePath":"/home/user/proj","dropAddDirs":["/home/user/proj"],"disallowedTools":["Bash"],"appendSystemPrompt":"p"}"#;
        let parsed = parse_metadata(text).expect("valid metadata");
        assert_eq!(parsed.shadow_path, "/s/abc");
        assert_eq!(parsed.drop_add_dirs, vec![String::from("/home/user/proj")]);
        assert_eq!(parsed.disallowed_tools, vec![String::from("Bash")]);
    }

    #[test]
    fn unsupported_version_is_rejected() {
        let text = r#"{"version":99,"shadowPath":"/s","remoteAuthority":"a","remotePath":"/p"}"#;
        assert!(parse_metadata(text).is_err());
        assert!(parse_metadata("not json").is_err());
    }

    #[test]
    fn joined_add_dir_is_dropped_and_others_kept() {
        let args = os_args(&["--verbose", "--add-dir=/home/user/proj", "--add-dir=/local/extra"]);
        assert_eq!(drop_add_dirs(&args, &metadata().drop_add_dirs), os_args(&["--verbose", "--add-dir=/local/extra"]));
    }

    #[test]
    fn separate_add_dir_values_are_filtered() {
        let mixed = os_args(&["--add-dir", "/home/user/proj", "/local/extra", "--debug"]);
        assert_eq!(drop_add_dirs(&mixed, &metadata().drop_add_dirs), os_args(&["--add-dir", "/local/extra", "--debug"]));
        let only_remote = os_args(&["--add-dir", "/home/user/proj", "--debug"]);
        assert_eq!(drop_add_dirs(&only_remote, &metadata().drop_add_dirs), os_args(&["--debug"]));
    }

    #[test]
    fn tools_and_prompt_are_appended() {
        let args = os_args(&["--output-format", "stream-json", "--add-dir=/home/user/proj"]);
        let expected = os_args(&["--output-format", "stream-json", "--disallowedTools=Bash,Read", "--append-system-prompt=remote project"]);
        assert_eq!(inject(&args, &metadata()), expected);
    }

    #[test]
    fn mcp_config_path_is_appended_when_present() {
        let mut with_mcp = metadata();
        with_mcp.mcp_config_path = String::from("/storage/shadows/abc.mcp.json");
        with_mcp.append_system_prompt = String::new();
        let injected = inject(&os_args(&["--verbose"]), &with_mcp);
        assert_eq!(injected, os_args(&["--verbose", "--disallowedTools=Bash,Read", "--mcp-config=/storage/shadows/abc.mcp.json"]));
    }

    #[test]
    fn existing_system_prompt_is_extended() {
        let joined = inject(&os_args(&["--append-system-prompt=base"]), &metadata());
        assert_eq!(joined[0], OsString::from("--append-system-prompt=base\n\nremote project"));
        let separate = inject(&os_args(&["--append-system-prompt", "base"]), &metadata());
        assert_eq!(separate[1], OsString::from("base\n\nremote project"));
    }

    #[test]
    fn loopback_endpoints_are_extracted_from_mcp_config() {
        let config = r#"{"mcpServers":{"airlock":{"type":"http","url":"http://127.0.0.1:50461/mcp"},"local":{"url":"http://localhost:8080/mcp"},"remote":{"url":"https://example.com/mcp"}}}"#;
        let mut endpoints: Vec<String> = loopback_endpoints(config).iter().map(|addr| addr.to_string()).collect();
        endpoints.sort();
        assert_eq!(endpoints, vec![String::from("127.0.0.1:50461"), String::from("127.0.0.1:8080")]);
        assert!(loopback_endpoints("not json").is_empty());
        assert!(loopback_endpoints(r#"{"other":{}}"#).is_empty());
    }

    #[test]
    fn builtin_tool_allowlist_comes_first_when_present() {
        let mut with_tools = metadata();
        with_tools.builtin_tools = Some(vec![String::from("Task"), String::from("WebFetch")]);
        with_tools.append_system_prompt = String::new();
        let injected = inject(&os_args(&["--verbose"]), &with_tools);
        assert_eq!(injected, os_args(&["--verbose", "--tools=Task,WebFetch", "--disallowedTools=Bash,Read"]));
    }

    #[test]
    fn builtin_tools_are_parsed_as_optional() {
        let without = parse_metadata(r#"{"version":1,"shadowPath":"/s","remoteAuthority":"a","remotePath":"/p"}"#).expect("valid");
        assert_eq!(without.builtin_tools, None);
        let with = parse_metadata(r#"{"version":1,"shadowPath":"/s","remoteAuthority":"a","remotePath":"/p","builtinTools":["Task"]}"#).expect("valid");
        assert_eq!(with.builtin_tools, Some(vec![String::from("Task")]));
    }

    #[test]
    fn existing_tools_flag_is_detected() {
        assert!(has_tools(&os_args(&["--tools=default"])));
        assert!(has_tools(&os_args(&["--tools", "Read"])));
        assert!(!has_tools(&os_args(&["--toolsfoo"])));
    }

    #[test]
    fn existing_disallowed_tools_are_detected() {
        assert!(has_disallowed_tools(&os_args(&["--disallowed-tools", "Edit"])));
        assert!(has_disallowed_tools(&os_args(&["--disallowedTools=Edit"])));
        assert!(!has_disallowed_tools(&os_args(&["--allowedTools=Edit"])));
    }
}
