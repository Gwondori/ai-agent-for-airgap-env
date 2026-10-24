//! 채팅 링크 바꾸기와 대리 파일 기록 어댑터.
//!
//! CLI -> 확장 줄에서 답변 속 원격 파일 링크를 찾아 대리 파일을 기록한 뒤 링크 대상을 대리 파일 경로로 바꾼다.
//! 대리 파일을 기록하지 못한 링크는 그대로 둔다.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::model::{LinkTarget, SharedLinkRoots};
use super::service;
use crate::relay::service::trim_line_end;

/// CLI -> 확장 줄의 링크를 바꾸는 전달 도우미.
pub struct LinkRewriter {
    roots: SharedLinkRoots,
    /// 이 프로세스에서 확인한 대리 파일과 그 크기. 같은 파일을 다시 확인하지 않는다.
    written: HashMap<PathBuf, u64>,
}

impl LinkRewriter {
    pub fn new(roots: SharedLinkRoots) -> Self {
        Self { roots, written: HashMap::new() }
    }

    /// 줄에 바꿀 링크가 있으면 대리 파일을 기록하고 링크를 바꾼 메시지를 반환한다. 바꾼 것이 없으면 None.
    pub fn rewrite_line(&mut self, line: &[u8]) -> Option<Value> {
        let roots = self.roots.read();
        if !service::may_contain_links(line, &roots)
        {
            return None;
        }
        let mut message = serde_json::from_slice::<Value>(trim_line_end(line)).ok()?;
        let written = &mut self.written;
        let mut resolve = |target: &LinkTarget| {
            let root = service::choose_root(&roots, &target.remote_path)?;
            let path = service::placeholder_path(&root.link_dir, &target.remote_path)?;
            match ensure_placeholder(&path, &service::placeholder_text(&target.remote_path, target.line), written)
            {
                Ok(()) => Some(service::markdown_path(&path)),
                Err(err) =>
                {
                    log::warn!("link placeholder not written for {}: {}: {}", target.remote_path, path.display(), err);
                    None
                }
            }
        };
        let count = service::rewrite_message(&mut message, &mut resolve);
        if count == 0
        {
            return None;
        }
        log::info!("chat file links rewritten items={}", count);
        Some(message)
    }
}

/// 대리 파일을 기록한다. 이미 같은 크기 이상이면 그대로 둔다. 상위 디렉터리가 없으면 만든다.
fn ensure_placeholder(path: &Path, text: &str, written: &mut HashMap<PathBuf, u64>) -> io::Result<()> {
    let size = text.len() as u64;
    if written.get(path).is_some_and(|&known| known >= size)
    {
        return Ok(());
    }
    let existing = fs::metadata(path).ok().filter(|metadata| metadata.is_file()).map_or(0, |metadata| metadata.len());
    if existing < size
    {
        if let Some(parent) = path.parent()
        {
            fs::create_dir_all(parent)?;
        }
        fs::write(path, text)?;
    }
    written.insert(path.to_path_buf(), existing.max(size));
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::core::testing::scratch_dir;

    #[test]
    fn links_point_to_written_placeholders() {
        let root = scratch_dir("link-placeholders");
        let link_dir = root.join("proj.codex-links");
        let roots = SharedLinkRoots::default();
        roots.add(service::link_root("/home/u/proj", link_dir.clone()).expect("link root"));
        let mut rewriter = LinkRewriter::new(roots);

        let line = format!("{}\n", json!({"method": "item/completed", "params": {"item": {"type": "agentMessage", "text": "[a](/home/u/proj/a.c:3) [h](/etc/hosts)"}}}));
        let message = rewriter.rewrite_line(line.as_bytes()).expect("rewritten");
        let text = message["params"]["item"]["text"].as_str().expect("text");

        let placeholder = service::placeholder_path(&link_dir, "/home/u/proj/a.c").expect("path");
        let hosts = service::placeholder_path(&link_dir, "/etc/hosts").expect("path");
        assert_eq!(text, format!("[a](<{}:3>) [h](<{}>)", service::markdown_path(&placeholder), service::markdown_path(&hosts)));
        assert_eq!(fs::read_to_string(&placeholder).expect("placeholder"), service::placeholder_text("/home/u/proj/a.c", Some(3)));
        assert!(hosts.is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn longer_placeholder_is_kept_and_shorter_one_grows() {
        let root = scratch_dir("link-grow");
        let path = root.join("x").join("a.c");
        let mut written = HashMap::new();
        ensure_placeholder(&path, &service::placeholder_text("/a.c", Some(10)), &mut written).expect("write");
        ensure_placeholder(&path, &service::placeholder_text("/a.c", Some(2)), &mut HashMap::new()).expect("keep");
        assert_eq!(fs::read_to_string(&path).expect("read").lines().count(), 10);
        ensure_placeholder(&path, &service::placeholder_text("/a.c", Some(20)), &mut written).expect("grow");
        assert_eq!(fs::read_to_string(&path).expect("read").lines().count(), 20);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lines_without_links_or_sessions_are_not_parsed() {
        let mut rewriter = LinkRewriter::new(SharedLinkRoots::default());
        assert!(rewriter.rewrite_line(b"{\"text\":\"[a](/a)\"}\n").is_none());
    }
}
