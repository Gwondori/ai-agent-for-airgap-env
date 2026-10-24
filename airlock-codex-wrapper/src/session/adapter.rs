//! 세션 메타데이터 읽기 어댑터.

use std::io::ErrorKind;
use std::path::Path;

use super::model::SessionMetadata;
use super::service;

/// 요청의 작업 폴더가 airlock shadow 이면 그 세션 메타데이터를 반환한다.
///
/// 메타데이터가 없으면 일반 세션으로 보고 None 을 반환한다.
/// 읽기·해석에 실패하거나 기록된 shadow 경로가 작업 폴더와 다르면 경고를 남기고 None 을 반환한다.
pub fn find_for_cwd(cwd: &str) -> Option<SessionMetadata> {
    let cwd_path = Path::new(cwd);
    let path = service::metadata_path_for(cwd_path)?;
    let text = match std::fs::read_to_string(&path)
    {
        Ok(text) => text,
        Err(err) if err.kind() == ErrorKind::NotFound => return None,
        Err(err) =>
        {
            log::warn!("session metadata unreadable: {}: {}", path.display(), err);
            return None;
        }
    };
    let metadata = match service::parse(&text)
    {
        Ok(metadata) => metadata,
        Err(err) =>
        {
            log::warn!("session metadata ignored: {}: {}", path.display(), err);
            return None;
        }
    };
    if !is_same_dir(&metadata.shadow_path, cwd_path)
    {
        log::warn!("session metadata ignored: {}: shadowPath {} does not match cwd {}", path.display(), metadata.shadow_path.display(), cwd);
        return None;
    }
    Some(metadata)
}

/// 두 경로가 같은 디렉터리인지 정규화한 경로로 비교한다. 정규화에 실패하면 다른 디렉터리로 본다.
fn is_same_dir(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right))
    {
        (Ok(left), Ok(right)) => left == right,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::testing::{scratch_dir, write_file};
    use crate::session::model::SESSION_METADATA_VERSION;

    fn metadata_for(shadow: &Path) -> String {
        serde_json::json!({
            "version": SESSION_METADATA_VERSION,
            "shadowPath": shadow,
            "remoteAuthority": "ssh-remote+host",
            "remotePath": "/home/u/proj",
            "environmentId": "airlock-proj",
            "execServerUrl": "ws://127.0.0.1:9000",
        })
        .to_string()
    }

    #[test]
    fn shadow_with_metadata_is_found() {
        let root = scratch_dir("session-found");
        let shadow = root.join("proj");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        write_file(&service::metadata_path_for(&shadow).expect("path"), &metadata_for(&shadow));
        let found = find_for_cwd(shadow.to_str().expect("utf-8 path")).expect("metadata");
        assert_eq!(found.remote_path, "/home/u/proj");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn folder_without_metadata_is_ordinary() {
        let root = scratch_dir("session-none");
        assert_eq!(find_for_cwd(root.to_str().expect("utf-8 path")), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn metadata_for_other_shadow_is_ignored() {
        let root = scratch_dir("session-mismatch");
        let shadow = root.join("proj");
        let other = root.join("other");
        std::fs::create_dir_all(&shadow).expect("create shadow");
        std::fs::create_dir_all(&other).expect("create other");
        write_file(&service::metadata_path_for(&shadow).expect("path"), &metadata_for(&other));
        assert_eq!(find_for_cwd(shadow.to_str().expect("utf-8 path")), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
