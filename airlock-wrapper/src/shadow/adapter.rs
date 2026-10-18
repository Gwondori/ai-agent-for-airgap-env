//! 세션 파일 입출력과 MCP 서버 준비 확인 어댑터.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::net::TcpStream;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

use super::model::SessionMetadata;
use super::service;

const TEMP_SUFFIX: &str = ".tmp";

/// 세션 표시 파일을 기록한다. 임시 파일에 쓴 뒤 이름을 바꿔 교체하므로 airlock 이 쓰다 만 내용을 읽지 않는다.
pub fn write_session_marker(cwd: &Path, cli: &Path, final_args: &[OsString]) -> Result<(), String> {
    let path = service::marker_path(cwd).ok_or_else(|| format!("no marker path for {}", cwd.display()))?;
    let marker = service::build_marker(cli, final_args, std::process::id(), humantime::format_rfc3339_millis(SystemTime::now()).to_string());
    let text = serde_json::to_string_pretty(&marker).map_err(|err| format!("failed to serialize marker: {}", err))?;
    let mut temp = path.clone().into_os_string();
    temp.push(TEMP_SUFFIX);
    std::fs::write(&temp, text).map_err(|err| format!("failed to write {}: {}", Path::new(&temp).display(), err))?;
    std::fs::rename(&temp, &path).map_err(|err| format!("failed to replace {}: {}", path.display(), err))
}

/// MCP 서버 준비 여부를 다시 확인하는 간격.
const MCP_POLL_INTERVAL: Duration = Duration::from_millis(200);
/// MCP 서버 한 곳에 TCP 접속을 시도하는 최대 시간.
const MCP_CONNECT_TIMEOUT: Duration = Duration::from_millis(300);

/// MCP 설정 파일의 루프백 서버가 모두 접속을 받는지 확인한다. 확인할 서버가 없으면 준비된 것으로 본다.
fn mcp_ready(config_path: &Path) -> bool {
    let text = match std::fs::read_to_string(config_path)
    {
        Ok(text) => text,
        Err(_) => return false,
    };
    service::loopback_endpoints(&text).iter().all(|addr| TcpStream::connect_timeout(addr, MCP_CONNECT_TIMEOUT).is_ok())
}

/// MCP 설정의 루프백 서버가 접속을 받을 때까지 기다린다.
///
/// 설정 파일은 매번 다시 읽어 airlock 이 포트를 바꾼 경우도 반영한다.
/// CLI 는 실행된 뒤에 설정 파일을 읽으므로, 준비된 뒤 실행하면 최신 주소로 접속한다.
/// 제한 시간 안에 준비되지 않으면 false 를 반환한다. 호출자는 그대로 CLI 를 실행한다.
pub fn wait_for_mcp(config_path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop
    {
        if mcp_ready(config_path)
        {
            return true;
        }
        if Instant::now() >= deadline
        {
            return false;
        }
        std::thread::sleep(MCP_POLL_INTERVAL);
    }
}

/// 두 경로가 같은 디렉터리를 가리키는지 확인한다. 대소문자, 심볼릭 링크, 드라이브 문자 표기 차이는 canonicalize 로 흡수한다.
fn is_same_dir(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right))
    {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// cwd 가 airlock shadow 디렉터리이면 세션 메타데이터를 읽는다.
///
/// 메타데이터 파일이 없으면 `Ok(None)` 을 반환한다. airlock 이 관리하지 않는 창의 세션은 이 경로로 그대로 통과한다.
pub fn load_for_cwd(cwd: &Path) -> Result<Option<SessionMetadata>, String> {
    let path = match service::metadata_path(cwd)
    {
        Some(path) => path,
        None => return Ok(None),
    };
    let text = match std::fs::read_to_string(&path)
    {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("failed to read {}: {}", path.display(), err)),
    };
    let metadata = service::parse_metadata(&text).map_err(|err| format!("{}: {}", path.display(), err))?;
    if !is_same_dir(cwd, Path::new(&metadata.shadow_path))
    {
        return Err(format!("{}: shadowPath {} does not match cwd {}", path.display(), metadata.shadow_path, cwd.display()));
    }
    Ok(Some(metadata))
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::path::PathBuf;

    /// 테스트 전용 임시 디렉터리. 스코프를 벗어나면 삭제한다.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("airlock-wrapper-{}-{}", name, std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create temp dir");
            TempDir(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_metadata(shadow: &Path, shadow_path: &Path) {
        let text = format!(r#"{{"version":1,"shadowPath":{},"remoteAuthority":"ssh-remote+host","remotePath":"/home/user/proj"}}"#, serde_json::to_string(&shadow_path.to_string_lossy()).expect("json string"));
        std::fs::write(service::metadata_path(shadow).expect("metadata path"), text).expect("write metadata");
    }

    #[test]
    fn missing_metadata_passes_through() {
        let temp = TempDir::new("missing");
        let shadow = temp.0.join("abc");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        assert_eq!(load_for_cwd(&shadow), Ok(None));
    }

    #[test]
    fn matching_metadata_is_loaded() {
        let temp = TempDir::new("matching");
        let shadow = temp.0.join("abc");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        write_metadata(&shadow, &shadow);
        let loaded = load_for_cwd(&shadow).expect("load").expect("metadata");
        assert_eq!(loaded.remote_path, "/home/user/proj");
    }

    fn write_mcp_config(dir: &Path, port: u16) -> PathBuf {
        let path = dir.join("abc.mcp.json");
        std::fs::write(&path, format!(r#"{{"mcpServers":{{"airlock":{{"type":"http","url":"http://127.0.0.1:{}/mcp"}}}}}}"#, port)).expect("write mcp config");
        path
    }

    #[test]
    fn listening_mcp_server_is_ready() {
        let temp = TempDir::new("mcp-ready");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let config = write_mcp_config(&temp.0, listener.local_addr().expect("addr").port());
        assert!(wait_for_mcp(&config, Duration::from_millis(500)));
    }

    #[test]
    fn closed_mcp_server_times_out() {
        let temp = TempDir::new("mcp-closed");
        let port = std::net::TcpListener::bind("127.0.0.1:0").expect("bind").local_addr().expect("addr").port();
        let config = write_mcp_config(&temp.0, port);
        let started = Instant::now();
        assert!(!wait_for_mcp(&config, Duration::from_millis(400)));
        assert!(started.elapsed() >= Duration::from_millis(400));
    }

    #[test]
    fn missing_mcp_config_is_not_ready() {
        let temp = TempDir::new("mcp-missing");
        assert!(!wait_for_mcp(&temp.0.join("none.mcp.json"), Duration::from_millis(100)));
    }

    #[test]
    fn session_marker_is_written_next_to_the_shadow() {
        let temp = TempDir::new("marker");
        let shadow = temp.0.join("abc");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        write_session_marker(&shadow, Path::new("/ext/claude"), &[OsString::from("--verbose")]).expect("write marker");
        let text = std::fs::read_to_string(temp.0.join("abc.session.json")).expect("read marker");
        let json: serde_json::Value = serde_json::from_str(&text).expect("json");
        assert_eq!(json["cliPath"], "/ext/claude");
        assert_eq!(json["finalArgs"][0], "--verbose");
        assert!(!temp.0.join("abc.session.json.tmp").exists());
    }

    #[test]
    fn mismatched_shadow_path_is_rejected() {
        let temp = TempDir::new("mismatched");
        let shadow = temp.0.join("abc");
        let other = temp.0.join("other");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        std::fs::create_dir_all(&other).expect("create other");
        write_metadata(&shadow, &other);
        assert!(load_for_cwd(&shadow).is_err());
    }
}
