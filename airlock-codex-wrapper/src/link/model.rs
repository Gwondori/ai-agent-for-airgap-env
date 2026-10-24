//! 링크 바꾸기에 쓰는 타입.

use std::path::PathBuf;
use std::sync::{Arc, PoisonError, RwLock, RwLockReadGuard};

/// airlock 세션 하나의 링크 대리 파일 규칙.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkRoot {
    /// 원격 루트 경로와 구분 문자 (예: `/home/u/proj/`). 원격 경로가 어느 세션의 것인지 고를 때 쓴다.
    pub remote_prefix: String,
    /// 이 세션의 대리 파일을 두는 로컬 디렉터리 (`<shadow>.codex-links`).
    pub link_dir: PathBuf,
}

/// 답변 속 원격 파일 링크 하나.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkTarget {
    /// 원격 POSIX 절대경로. 줄 위치 표시는 뺀 값이다.
    pub remote_path: String,
    /// 링크가 가리키는 줄(1부터). 없으면 None.
    pub line: Option<u32>,
}

/// 이 창에서 알아 둔 airlock 세션의 링크 규칙 목록. 확장 -> CLI 방향이 세션을 알아 두면서 채우고, CLI -> 확장 방향이 읽는다.
#[derive(Debug, Clone, Default)]
pub struct SharedLinkRoots(Arc<RwLock<Vec<LinkRoot>>>);

impl SharedLinkRoots {
    /// 규칙을 추가한다. 같은 규칙이 있으면 그대로 둔다.
    pub fn add(&self, root: LinkRoot) {
        let mut roots = self.0.write().unwrap_or_else(PoisonError::into_inner);
        if !roots.contains(&root)
        {
            roots.push(root);
        }
    }

    /// 규칙 목록을 읽는다. 다른 스레드가 쓰다 중단됐어도 남은 목록을 쓴다.
    pub fn read(&self) -> RwLockReadGuard<'_, Vec<LinkRoot>> {
        self.0.read().unwrap_or_else(PoisonError::into_inner)
    }
}
