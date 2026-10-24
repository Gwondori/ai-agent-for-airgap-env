//! 채팅 파일 링크를 로컬 대리 파일 경로로 바꾸는 순수 함수. I/O 는 하지 않는다.
//!
//! 모델은 파일 링크를 `[app.py](/abs/path/app.py:12)` 처럼 원격 절대경로로 쓴다. 공식 확장의 화면은 절대경로 대상만 파일 링크로 보고
//! (상대경로는 웹 링크로 연다), 확장은 절대경로를 로컬 파일로만 연다. 그래서 원격 경로마다 로컬 대리 파일을 두고 링크 대상을 그 경로로 바꾼다.
//! 대리 파일이 편집기에 열리면 airlock 확장이 첫 줄의 원격 경로를 읽어 같은 줄 위치로 원격 파일을 연다.
//!
//! 대리 파일은 `<shadow>.codex-links/<원격 경로 해시>/<파일 이름>` 에 둔다. 원격 경로 구조를 그대로 옮기지 않는 이유:
//! 같은 이름의 파일·디렉터리 충돌과 Windows 경로 길이 제한을 피하고, 편집기 탭에는 파일 이름만 보이게 한다.
//! 답변이 끝나면 `item/completed` 의 전체 글이 스트리밍으로 받은 글을 대신하므로 스트리밍 조각(delta)은 바꾸지 않는다.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::model::{LinkRoot, LinkTarget};

/// 원격 경로 구분 문자. 원격은 POSIX 경로다.
const REMOTE_SEPARATOR: char = '/';
/// `//` 로 시작하는 대상은 호스트가 붙은 경로라 바꾸지 않는다.
const NETWORK_PATH_PREFIX: &str = "//";
/// 마크다운 링크 대상의 시작과 꺾쇠 괄호. 공백이 있는 경로는 꺾쇠 괄호로 감싼다.
const LINK_TARGET_OPENER: &str = "](";
const ANGLE_OPEN: char = '<';
const ANGLE_CLOSE: char = '>';
const PAREN_OPEN: char = '(';
const PAREN_CLOSE: char = ')';
/// 바꿀 링크 대상(원격 절대경로)의 시작. 빠른 판별에 쓴다.
const ABSOLUTE_TARGET_OPENERS: [&str; 2] = ["](/", "](</"];
/// 줄 위치 표시. `path:12`, `path:12:3`, `path#L12`, `path#L12C3` 형식이다 (공식 확장의 링크 해석 규칙).
const LINE_COLON: char = ':';
const LINE_ANCHOR: &str = "#L";
const LINE_SUFFIX_CHARS: [char; 5] = [':', '-', '\u{2013}', 'C', 'L'];
/// 대리 파일 첫 줄의 시작 문구. 뒤에 공백 하나와 원격 경로가 온다. airlock 확장의 CODEX_PLACEHOLDER_PREFIX 와 같다.
pub const PLACEHOLDER_HEADER: &str = "Airlock placeholder for the remote file";
/// 대리 파일의 최대 줄 수.
const MAX_PLACEHOLDER_LINES: u32 = 200_000;
const LINE_BREAK: &str = "\n";
/// 로컬 경로를 링크에 쓸 때의 구분 문자. 마크다운에서 `\` 는 이스케이프 문자라 Windows 경로도 `/` 로 쓴다.
const WINDOWS_SEPARATOR: char = '\\';
/// FNV-1a 64비트 해시 상수. 대리 파일 디렉터리 이름을 원격 경로마다 고정되게 만든다.
const FNV_OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
/// 링크를 바꿀 항목의 종류 필드와 글 필드 (app-server v2 ThreadItem).
const FIELD_TYPE: &str = "type";
const FIELD_TEXT: &str = "text";
/// 모델이 쓴 마크다운 글을 담는 항목 종류.
const TEXT_ITEM_TYPES: [&str; 2] = ["agentMessage", "plan"];

/// 글 안에서 찾은 원격 절대경로 링크 대상의 위치.
struct TargetSpan<'a> {
    /// 링크 대상(꺾쇠 괄호 포함)의 바이트 범위.
    start: usize,
    end: usize,
    path: &'a str,
    /// 줄 위치 표시. 없으면 빈 문자열.
    suffix: &'a str,
}

/// 원격 루트 경로와 대리 파일 디렉터리로 링크 규칙을 만든다. 원격 루트가 절대경로가 아니면 None.
pub fn link_root(remote_path: &str, link_dir: PathBuf) -> Option<LinkRoot> {
    if !remote_path.starts_with(REMOTE_SEPARATOR)
    {
        return None;
    }
    let root = remote_path.trim_end_matches(REMOTE_SEPARATOR);
    Some(LinkRoot { remote_prefix: format!("{root}{REMOTE_SEPARATOR}"), link_dir })
}

/// 원격 경로가 속한 세션의 규칙을 고른다. 어느 원격 루트에도 속하지 않으면 첫 번째 규칙을 쓴다 (한 창의 세션은 모두 같은 원격 호스트다).
pub fn choose_root<'a>(roots: &'a [LinkRoot], remote_path: &str) -> Option<&'a LinkRoot> {
    roots.iter().find(|root| remote_path.starts_with(&root.remote_prefix)).or_else(|| roots.first())
}

/// 줄에 바꿀 링크가 있을 수 있는지 바이트로 확인한다. 모든 줄을 해석하지 않기 위한 빠른 판별이다.
/// JSON 문자열은 `/`, `<`, `]`, `(` 를 이스케이프하지 않으므로 원문 그대로 찾는다.
pub fn may_contain_links(line: &[u8], roots: &[LinkRoot]) -> bool {
    !roots.is_empty() && ABSOLUTE_TARGET_OPENERS.iter().any(|opener| line.windows(opener.len()).any(|window| window == opener.as_bytes()))
}

/// 원격 경로의 대리 파일 경로를 반환한다. 파일 이름이 없는 경로(`/` 로 끝남)면 None.
pub fn placeholder_path(link_dir: &Path, remote_path: &str) -> Option<PathBuf> {
    let name = remote_path.rsplit(REMOTE_SEPARATOR).next().filter(|name| !name.is_empty())?;
    Some(link_dir.join(format!("{:016x}", fnv1a(remote_path))).join(name))
}

/// 대리 파일 내용을 만든다. 첫 줄은 원격 경로, 나머지는 빈 줄이다. 링크의 줄 위치가 잘리지 않게 그 줄 수만큼 둔다.
pub fn placeholder_text(remote_path: &str, line: Option<u32>) -> String {
    let lines = line.unwrap_or(1).clamp(1, MAX_PLACEHOLDER_LINES) as usize;
    format!("{PLACEHOLDER_HEADER} {remote_path}{}", LINE_BREAK.repeat(lines))
}

/// 로컬 경로를 마크다운 링크 대상으로 쓸 문자열로 바꾼다.
pub fn markdown_path(path: &Path) -> String {
    path.to_string_lossy().replace(WINDOWS_SEPARATOR, &REMOTE_SEPARATOR.to_string())
}

/// FNV-1a 64비트 해시.
fn fnv1a(text: &str) -> u64 {
    text.bytes().fold(FNV_OFFSET_BASIS, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME))
}

/// 마크다운 글에서 원격 절대경로 링크 대상을 찾는다. 링크가 아닌 본문의 경로, 상대경로, URL 대상은 제외한다.
fn absolute_targets(text: &str) -> Vec<TargetSpan<'_>> {
    let mut spans = Vec::new();
    let mut from = 0;
    while let Some(found) = text[from..].find(LINK_TARGET_OPENER)
    {
        let start = from + found + LINK_TARGET_OPENER.len();
        from = start;
        let rest = &text[start..];
        let (destination, length) = match rest.strip_prefix(ANGLE_OPEN)
        {
            Some(inner) => match inner.find([ANGLE_CLOSE, '\n'])
            {
                Some(close) if inner[close..].starts_with(ANGLE_CLOSE) => (&inner[..close], close + 2),
                _ => continue,
            },
            None =>
            {
                let end = plain_destination_end(rest);
                (&rest[..end], end)
            }
        };
        if !destination.starts_with(REMOTE_SEPARATOR) || destination.starts_with(NETWORK_PATH_PREFIX)
        {
            continue;
        }
        let (path, suffix) = split_line_suffix(destination);
        spans.push(TargetSpan { start, end: start + length, path, suffix });
        from = start + length;
    }
    spans
}

/// 꺾쇠 괄호 없는 링크 대상의 끝을 찾는다. 공백이나 짝이 없는 `)` 에서 끝난다 (CommonMark 규칙).
fn plain_destination_end(rest: &str) -> usize {
    let mut depth = 0usize;
    for (index, c) in rest.char_indices()
    {
        match c
        {
            PAREN_OPEN => depth += 1,
            PAREN_CLOSE if depth == 0 => return index,
            PAREN_CLOSE => depth -= 1,
            c if c.is_whitespace() => return index,
            _ => {}
        }
    }
    rest.len()
}

/// 링크 대상을 경로와 줄 위치 표시로 나눈다.
fn split_line_suffix(destination: &str) -> (&str, &str) {
    if let Some(anchor) = destination.rfind(LINE_ANCHOR).filter(|&anchor| is_line_suffix(&destination[anchor + LINE_ANCHOR.len()..]))
    {
        return destination.split_at(anchor);
    }
    destination.match_indices(LINE_COLON).map(|(index, _)| index).find(|&index| is_line_suffix(&destination[index + 1..])).map_or((destination, ""), |index| destination.split_at(index))
}

/// 줄 위치 표시의 나머지 부분인지 확인한다. 숫자로 시작하고 숫자와 구분 문자만 있어야 한다.
fn is_line_suffix(rest: &str) -> bool {
    rest.starts_with(|c: char| c.is_ascii_digit()) && rest.chars().all(|c| c.is_ascii_digit() || LINE_SUFFIX_CHARS.contains(&c))
}

/// 줄 위치 표시에서 줄 번호를 꺼낸다.
fn suffix_line(suffix: &str) -> Option<u32> {
    let digits: String = suffix.trim_start_matches(LINE_ANCHOR).trim_start_matches(LINE_COLON).chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// 마크다운 글의 원격 절대경로 링크 대상을 `resolve` 가 돌려준 로컬 경로로 바꾼다. 바뀐 것이 없으면 None.
/// `resolve` 가 None 을 돌려준 링크는 그대로 둔다. 바꾼 대상은 공백이 있어도 되게 꺾쇠 괄호로 감싼다.
pub fn rewrite_text(text: &str, resolve: &mut dyn FnMut(&LinkTarget) -> Option<String>) -> Option<String> {
    let mut rewritten = String::with_capacity(text.len());
    let mut copied = 0;
    for span in absolute_targets(text)
    {
        let target = LinkTarget { remote_path: span.path.to_owned(), line: suffix_line(span.suffix) };
        let Some(local) = resolve(&target) else {
            continue;
        };
        rewritten.push_str(&text[copied..span.start]);
        rewritten.push(ANGLE_OPEN);
        rewritten.push_str(&local);
        rewritten.push_str(span.suffix);
        rewritten.push(ANGLE_CLOSE);
        copied = span.end;
    }
    if copied == 0
    {
        return None;
    }
    rewritten.push_str(&text[copied..]);
    Some(rewritten)
}

/// 메시지 안의 모든 답변·계획 항목 글에서 링크를 바꾸고, 바꾼 항목 수를 반환한다.
/// 알림(`item/completed`, `turn/completed`)과 지난 대화를 담은 응답(`thread/resume`, `thread/read` 등)을 같은 방법으로 다룬다.
pub fn rewrite_message(message: &mut Value, resolve: &mut dyn FnMut(&LinkTarget) -> Option<String>) -> usize {
    match message
    {
        Value::Object(fields) =>
        {
            let is_text_item = fields.get(FIELD_TYPE).and_then(Value::as_str).is_some_and(|kind| TEXT_ITEM_TYPES.contains(&kind));
            let mut count = 0;
            if let Some(Value::String(text)) = fields.get_mut(FIELD_TEXT).filter(|_| is_text_item)
            {
                if let Some(next) = rewrite_text(text, resolve)
                {
                    *text = next;
                    count += 1;
                }
            }
            count + fields.values_mut().map(|child| rewrite_message(child, resolve)).sum::<usize>()
        }
        Value::Array(items) => items.iter_mut().map(|item| rewrite_message(item, resolve)).sum(),
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// 원격 경로를 `/local<원격 경로>` 로 바꾸고 받은 링크를 기록하는 resolve.
    fn rewrite_all(text: &str) -> (Option<String>, Vec<LinkTarget>) {
        let mut seen = Vec::new();
        let rewritten = rewrite_text(text, &mut |target| {
            seen.push(target.clone());
            Some(format!("/local{}", target.remote_path))
        });
        (rewritten, seen)
    }

    #[test]
    fn link_root_requires_absolute_remote_path() {
        let root = link_root("/home/u/proj/", PathBuf::from("links")).expect("link root");
        assert_eq!(root.remote_prefix, "/home/u/proj/");
        assert_eq!(link_root("/", PathBuf::from("links")).map(|root| root.remote_prefix).as_deref(), Some("/"));
        assert_eq!(link_root("proj", PathBuf::from("links")), None);
    }

    #[test]
    fn remote_path_picks_its_own_session_or_the_first() {
        let roots = [link_root("/home/u/a", PathBuf::from("a")).expect("a"), link_root("/srv/b", PathBuf::from("b")).expect("b")];
        assert_eq!(choose_root(&roots, "/srv/b/x").map(|root| root.link_dir.clone()), Some(PathBuf::from("b")));
        assert_eq!(choose_root(&roots, "/etc/hosts").map(|root| root.link_dir.clone()), Some(PathBuf::from("a")));
        assert_eq!(choose_root(&[], "/etc/hosts"), None);
    }

    #[test]
    fn absolute_link_targets_are_replaced_with_line_suffix_kept() {
        let text = "See [main.c](/home/u/proj/src/main.c:12), [notes](</home/u/My Notes.md#L3>), [hosts](/etc/hosts) and `[a](/a_(1).txt)`.";
        let (rewritten, seen) = rewrite_all(text);
        let expected = "See [main.c](</local/home/u/proj/src/main.c:12>), [notes](</local/home/u/My Notes.md#L3>), [hosts](</local/etc/hosts>) and `[a](</local/a_(1).txt>)`.";
        assert_eq!(rewritten.as_deref(), Some(expected));
        let lines: Vec<Option<u32>> = seen.iter().map(|target| target.line).collect();
        assert_eq!(lines, vec![Some(12), Some(3), None, None]);
        assert_eq!(seen[0].remote_path, "/home/u/proj/src/main.c");
    }

    #[test]
    fn line_suffix_forms_are_recognized() {
        assert_eq!(split_line_suffix("/a/b.c:12:5"), ("/a/b.c", ":12:5"));
        assert_eq!(split_line_suffix("/a/b.c#L7C2"), ("/a/b.c", "#L7C2"));
        assert_eq!(split_line_suffix("/a/b:c.txt"), ("/a/b:c.txt", ""));
        assert_eq!(split_line_suffix("/a/b.c"), ("/a/b.c", ""));
        assert_eq!(suffix_line(":12:5"), Some(12));
        assert_eq!(suffix_line("#L7C2"), Some(7));
        assert_eq!(suffix_line(""), None);
    }

    #[test]
    fn other_targets_and_plain_paths_are_left_alone() {
        let text = "Ran `ls /home/u/proj/src` in /home/u/proj/. Links: [rel](src/a.c), [web](https://example.com/a), [unc](//host/share/a), [empty](), [open](</a/b";
        assert_eq!(rewrite_all(text).0, None);
    }

    #[test]
    fn unresolved_targets_stay_as_they_were() {
        let text = "[a](/a) [b](/b)";
        let rewritten = rewrite_text(text, &mut |target| (target.remote_path == "/b").then(|| String::from("/local/b")));
        assert_eq!(rewritten.as_deref(), Some("[a](/a) [b](</local/b>)"));
    }

    #[test]
    fn placeholder_sits_in_hashed_folder_and_keeps_line_count() {
        let path = placeholder_path(Path::new("links"), "/home/u/proj/Makefile").expect("path");
        assert_eq!(path.file_name().and_then(|name| name.to_str()), Some("Makefile"));
        assert_eq!(path.parent().and_then(Path::parent), Some(Path::new("links")));
        assert_eq!(placeholder_path(Path::new("links"), "/home/u/proj/Makefile"), Some(path.clone()));
        assert_ne!(placeholder_path(Path::new("links"), "/srv/Makefile"), Some(path));
        assert_eq!(placeholder_path(Path::new("links"), "/home/u/dir/"), None);
        assert_eq!(placeholder_text("/a/b", None), "Airlock placeholder for the remote file /a/b\n");
        assert_eq!(placeholder_text("/a/b", Some(3)).lines().count(), 3);
    }

    #[test]
    fn local_paths_use_forward_slashes_in_links() {
        assert_eq!(markdown_path(Path::new(r"C:\Users\u\links\a.txt")), "C:/Users/u/links/a.txt");
    }

    #[test]
    fn only_text_items_are_rewritten_in_messages() {
        let mut resolve = |target: &LinkTarget| Some(format!("/local{}", target.remote_path));
        let mut message = json!({"method": "item/completed", "params": {"item": {"type": "agentMessage", "id": "i", "text": "[x](/home/u/proj/x)"}}});
        assert_eq!(rewrite_message(&mut message, &mut resolve), 1);
        assert_eq!(message["params"]["item"]["text"], "[x](</local/home/u/proj/x>)");

        let mut output = json!({"method": "item/completed", "params": {"item": {"type": "commandExecution", "aggregatedOutput": "[x](/home/u/proj/x)"}}});
        assert_eq!(rewrite_message(&mut output, &mut resolve), 0);

        let mut history = json!({"id": "r", "result": {"thread": {"turns": [{"items": [
            {"type": "userMessage", "content": [{"type": "text", "text": "[x](/x)"}]},
            {"type": "plan", "text": "- [b](/b:2)"},
            {"type": "agentMessage", "text": "[a](/a)"},
        ]}]}}});
        assert_eq!(rewrite_message(&mut history, &mut resolve), 2);
        assert_eq!(history["result"]["thread"]["turns"][0]["items"][0]["content"][0]["text"], "[x](/x)");
    }

    #[test]
    fn quick_check_finds_absolute_link_targets_in_raw_lines() {
        let roots = [link_root("/home/u/proj", PathBuf::from("links")).expect("root")];
        assert!(may_contain_links(br#"{"text":"[x](/home/u/proj/x)"}"#, &roots));
        assert!(may_contain_links(br#"{"text":"[x](</opt/a b)"}"#, &roots));
        assert!(!may_contain_links(br#"{"cwd":"/home/u/proj/x","text":"[a](src/a)"}"#, &roots));
        assert!(!may_contain_links(br#"{"text":"[x](/x)"}"#, &[]));
    }
}
