//! 세션 메타데이터 위치 계산과 내용 해석. 파일 I/O 는 하지 않는다.

use std::path::{Path, PathBuf};

use super::model::{SessionMetadata, SESSION_METADATA_VERSION};

/// shadow 디렉터리 이름 뒤에 붙는 메타데이터 파일 접미어. Claude 용 세션 메타데이터(`<shadow>.json`)와 구분한다.
const METADATA_SUFFIX: &str = ".codex.json";
/// shadow 디렉터리 이름 뒤에 붙는 채팅 링크 대리 파일 디렉터리 접미어. airlock 확장의 CODEX_LINKS_SUFFIX 와 같다.
const LINK_DIR_SUFFIX: &str = ".codex-links";

/// shadow 디렉터리 옆 메타데이터 파일 경로(`<shadow>.codex.json`)를 반환한다.
pub fn metadata_path_for(shadow: &Path) -> Option<PathBuf> {
    sibling_with_suffix(shadow, METADATA_SUFFIX)
}

/// shadow 디렉터리 옆 채팅 링크 대리 파일 디렉터리 경로(`<shadow>.codex-links`)를 반환한다.
pub fn link_dir_for(shadow: &Path) -> Option<PathBuf> {
    sibling_with_suffix(shadow, LINK_DIR_SUFFIX)
}

/// shadow 디렉터리 이름에 접미어를 붙인 옆 경로를 반환한다.
fn sibling_with_suffix(shadow: &Path, suffix: &str) -> Option<PathBuf> {
    let name = shadow.file_name()?;
    let mut file_name = name.to_os_string();
    file_name.push(suffix);
    Some(shadow.with_file_name(file_name))
}

/// 메타데이터 내용을 해석하고 버전과 필수 값을 확인한다.
///
/// `execServerUrl` 은 비어 있어도 된다. airlock 이 원격 exec-server 를 준비하는 동안의 상태이며, 이때도 airlock 세션으로 알아봐야
/// Codex 가 shadow 에서 로컬로 명령을 실행하지 않는다.
pub fn parse(text: &str) -> Result<SessionMetadata, String> {
    let metadata: SessionMetadata = serde_json::from_str(text).map_err(|err| err.to_string())?;
    if metadata.version != SESSION_METADATA_VERSION
    {
        return Err(format!("unsupported version {} (expected {})", metadata.version, SESSION_METADATA_VERSION));
    }
    let required = [("remotePath", &metadata.remote_path), ("environmentId", &metadata.environment_id)];
    if let Some((name, _)) = required.iter().find(|(_, value)| value.trim().is_empty())
    {
        return Err(format!("{} is empty", name));
    }
    Ok(metadata)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn metadata_json(version: u32, remote_path: &str) -> String {
        format!(
            r#"{{"version":{},"shadowPath":"/shadow/proj","remoteAuthority":"ssh-remote+host","remotePath":"{}","environmentId":"airlock-proj","execServerUrl":"ws://127.0.0.1:9000"}}"#,
            version, remote_path
        )
    }

    #[test]
    fn metadata_sits_next_to_shadow() {
        let shadow = Path::new("shadows").join("proj");
        assert_eq!(metadata_path_for(&shadow), Some(Path::new("shadows").join("proj.codex.json")));
        assert_eq!(link_dir_for(&shadow), Some(Path::new("shadows").join("proj.codex-links")));
    }

    #[test]
    fn valid_metadata_is_parsed() {
        let metadata = parse(&metadata_json(SESSION_METADATA_VERSION, "/home/u/proj")).expect("parse");
        assert_eq!(metadata.remote_path, "/home/u/proj");
        assert_eq!(metadata.environment_id, "airlock-proj");
        assert_eq!(metadata.auth_bearer_token, None);
    }

    #[test]
    fn other_version_is_rejected() {
        assert!(parse(&metadata_json(SESSION_METADATA_VERSION + 1, "/home/u/proj")).is_err());
    }

    #[test]
    fn empty_required_value_is_rejected() {
        assert!(parse(&metadata_json(SESSION_METADATA_VERSION, " ")).unwrap_err().contains("remotePath"));
    }

    #[test]
    fn pending_metadata_is_still_a_session() {
        let text = metadata_json(SESSION_METADATA_VERSION, "/home/u/proj").replace("ws://127.0.0.1:9000", "");
        let metadata = parse(&text).expect("parse");
        assert!(!metadata.is_ready());
        assert!(parse(&metadata_json(SESSION_METADATA_VERSION, "/home/u/proj")).expect("parse").is_ready());
    }

    #[test]
    fn unknown_field_is_rejected() {
        let text = metadata_json(SESSION_METADATA_VERSION, "/home/u/proj").replacen('{', r#"{"extra":1,"#, 1);
        assert!(parse(&text).is_err());
    }

    #[test]
    fn token_is_hidden_in_debug_output() {
        let text = metadata_json(SESSION_METADATA_VERSION, "/home/u/proj").replacen('{', r#"{"authBearerToken":"secret-value","#, 1);
        let metadata = parse(&text).expect("parse");
        assert!(!format!("{:?}", metadata).contains("secret-value"));
    }
}
