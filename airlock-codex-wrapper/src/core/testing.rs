//! 여러 도메인의 테스트가 함께 쓰는 도우미.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// 테스트마다 겹치지 않는 임시 디렉터리를 만든다.
pub fn scratch_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_nanos()).unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("airlock-codex-test-{}-{}-{}", label, std::process::id(), nanos));
    std::fs::create_dir_all(&dir).expect("create scratch dir");
    dir
}

/// 상위 디렉터리를 만들고 파일을 쓴다.
pub fn write_file(path: &Path, contents: &str) {
    std::fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
    std::fs::write(path, contents).expect("write file");
}
