//! 줄 분리와 로그용 렌더링. I/O 는 하지 않는다.

use serde_json::Value;

use crate::core::mask;

/// 줄 구분 문자와 Windows 줄 끝 문자.
const LINE_FEED: u8 = b'\n';
const CARRIAGE_RETURN: u8 = b'\r';

/// 바이트 조각을 받아 완성된 줄을 돌려준다. 받은 바이트를 그대로 전달할 수 있도록 줄 끝(`\n`, `\r\n`)을 포함한다.
#[derive(Debug, Default)]
pub struct LineSplitter {
    pending: Vec<u8>,
}

impl LineSplitter {
    /// 조각을 추가하고 이번에 완성된 줄을 반환한다.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<Vec<u8>> {
        let mut lines = Vec::new();
        let mut rest = chunk;
        while let Some(pos) = rest.iter().position(|&byte| byte == LINE_FEED)
        {
            self.pending.extend_from_slice(&rest[..=pos]);
            lines.push(std::mem::take(&mut self.pending));
            rest = &rest[pos + 1..];
        }
        self.pending.extend_from_slice(rest);
        lines
    }

    /// 줄 끝 없이 남은 내용을 반환한다.
    pub fn finish(self) -> Option<Vec<u8>> {
        if self.pending.is_empty()
        {
            None
        }
        else
        {
            Some(self.pending)
        }
    }
}

/// 줄 끝(`\n`, `\r\n`)을 뺀 내용을 반환한다.
pub fn trim_line_end(line: &[u8]) -> &[u8] {
    let line = line.strip_suffix(&[LINE_FEED]).unwrap_or(line);
    line.strip_suffix(&[CARRIAGE_RETURN]).unwrap_or(line)
}

/// JSON 값의 민감 정보를 가린다.
///
/// 민감한 이름의 키 아래 문자열은 모두 가리고(`forced`), 그 외 문자열은 토큰 형태의 단어만 가린다.
/// 숫자와 불리언은 비밀이 아니므로 그대로 둔다.
pub fn mask_value(value: &mut Value, forced: bool) {
    match value
    {
        Value::Object(map) =>
        {
            for (key, child) in map.iter_mut()
            {
                let sensitive = forced || mask::is_sensitive_name(key);
                mask_value(child, sensitive);
            }
        }
        Value::Array(items) =>
        {
            for item in items.iter_mut()
            {
                mask_value(item, forced);
            }
        }
        Value::String(text) =>
        {
            if forced && !text.is_empty()
            {
                *text = String::from(mask::MASK);
            }
            else
            {
                *text = mask::mask_text(text);
            }
        }
        _ => {}
    }
}

/// 한 줄을 로그용 문자열로 바꾼다. JSON 이면 마스킹 후 한 줄로 다시 직렬화하고, 아니면 텍스트로 마스킹한다.
pub fn render_line(line: &[u8]) -> String {
    match serde_json::from_slice::<Value>(line)
    {
        Ok(mut value) =>
        {
            mask_value(&mut value, false);
            value.to_string()
        }
        Err(_) => mask::mask_text(&String::from_utf8_lossy(line)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_split_across_chunks_with_line_ends() {
        let mut splitter = LineSplitter::default();
        assert_eq!(splitter.push(b"{\"a\":"), Vec::<Vec<u8>>::new());
        assert_eq!(splitter.push(b"1}\r\n{\"b\":2}\nrest"), vec![b"{\"a\":1}\r\n".to_vec(), b"{\"b\":2}\n".to_vec()]);
        assert_eq!(splitter.finish(), Some(b"rest".to_vec()));
    }

    #[test]
    fn line_end_is_trimmed() {
        assert_eq!(trim_line_end(b"{}\r\n"), b"{}");
        assert_eq!(trim_line_end(b"{}\n"), b"{}");
        assert_eq!(trim_line_end(b"{}"), b"{}");
    }

    #[test]
    fn empty_tail_is_none() {
        let mut splitter = LineSplitter::default();
        splitter.push(b"done\n");
        assert_eq!(splitter.finish(), None);
    }

    #[test]
    fn json_paths_are_kept_and_tokens_are_masked() {
        let line = br#"{"method":"thread/start","params":{"cwd":"/home/u/proj","auth":{"apiKey":"abc","accessToken":"xyz"},"authMode":"chatgpt","count":3}}"#;
        let rendered: Value = serde_json::from_str(&render_line(line)).expect("json");
        assert_eq!(rendered["params"]["cwd"], "/home/u/proj");
        assert_eq!(rendered["params"]["auth"]["apiKey"], mask::MASK);
        assert_eq!(rendered["params"]["auth"]["accessToken"], mask::MASK);
        assert_eq!(rendered["params"]["authMode"], "chatgpt");
        assert_eq!(rendered["params"]["count"], 3);
    }

    #[test]
    fn secret_inside_free_text_value_is_masked() {
        let line = br#"{"text":"use Bearer abcdef in header"}"#;
        let rendered: Value = serde_json::from_str(&render_line(line)).expect("json");
        assert_eq!(rendered["text"], "use Bearer *** in header");
    }

    #[test]
    fn non_json_line_is_rendered_as_text() {
        assert_eq!(render_line(b"WARN token=sk-abcdefghijklmnopqrstuvwxyz"), "WARN token=***");
    }
}
