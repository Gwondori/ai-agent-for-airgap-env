//! 로그에 남기기 전 민감 정보를 가리는 규칙.
//!
//! 환경변수 이름, JSON 키 이름, 자유 텍스트 안의 토큰 형태 문자열에 공통으로 적용한다.

/// 가린 값 대신 기록하는 문자열.
pub const MASK: &str = "***";

/// 이름의 마지막 단어가 이 단어로 끝나면 민감 정보로 본다 (예: apiKey, access_token, X-Auth, apikey).
/// 마지막 단어만 보므로 keyPath, authMode, author 처럼 앞쪽이나 다른 단어 안에 들어간 경우는 해당하지 않는다.
const SECRET_WORDS: [&str; 8] = ["token", "key", "secret", "password", "auth", "authorization", "cookie", "credential"];

/// 복수형 어미. 마지막 단어에서 제거한 뒤 비교한다 (예: cookies, credentials).
const PLURAL_SUFFIX: char = 's';

/// Bearer 접두어. 이 단어 다음에 오는 값은 가린다.
const BEARER: &str = "bearer";

/// `name=value` 형태에서 이름과 값을 나누는 문자.
const ASSIGN_SEPARATORS: [char; 2] = ['=', ':'];

/// OpenAI API 키 접두어와 판정에 쓰는 최소 길이.
const API_KEY_PREFIX: &str = "sk-";
const API_KEY_MIN_LEN: usize = 20;

/// JWT 접두어(`{"` 의 base64), 구분자 개수, 판정에 쓰는 최소 길이.
const JWT_PREFIX: &str = "eyJ";
const JWT_DOT_COUNT: usize = 2;
const JWT_MIN_LEN: usize = 40;

/// 이름의 마지막 단어를 소문자로 반환한다.
/// 영숫자가 아닌 문자(`_`, `-`, `.` 등)와 camelCase 경계로 단어를 나눈다. 연속된 대문자는 약어로 보고 다음 단어와 나눈다 (APIKey -> API, Key).
fn last_word(name: &str) -> String {
    let segment = name.rsplit(|c: char| !c.is_ascii_alphanumeric()).find(|part| !part.is_empty()).unwrap_or_default();
    let bytes = segment.as_bytes();
    let mut start = 0;
    for index in 1..bytes.len()
    {
        let next_is_lower = bytes.get(index + 1).is_some_and(u8::is_ascii_lowercase);
        if bytes[index].is_ascii_uppercase() && (!bytes[index - 1].is_ascii_uppercase() || next_is_lower)
        {
            start = index;
        }
    }
    segment[start..].to_ascii_lowercase()
}

/// 이름(환경변수, JSON 키, 헤더)이 민감 정보로 보이는지 확인한다. 마지막 단어가 비밀을 뜻하는 단어로 끝나는지 본다.
pub fn is_sensitive_name(name: &str) -> bool {
    let word = last_word(name);
    let stem = word.strip_suffix(PLURAL_SUFFIX).unwrap_or(&word);
    SECRET_WORDS.iter().any(|secret| stem.ends_with(secret))
}

/// 단어 앞뒤의 따옴표, 괄호 등을 제거한다. 토큰에 쓰이는 문자는 남긴다.
fn trim_punctuation(word: &str) -> &str {
    word.trim_matches(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.'))
}

/// 문자열이 API 키나 JWT 처럼 보이는지 확인한다.
pub fn looks_like_secret(word: &str) -> bool {
    let token = trim_punctuation(word);
    let is_api_key = token.starts_with(API_KEY_PREFIX) && token.len() >= API_KEY_MIN_LEN;
    let is_jwt = token.starts_with(JWT_PREFIX) && token.matches('.').count() == JWT_DOT_COUNT && token.len() >= JWT_MIN_LEN;
    is_api_key || is_jwt
}

/// `name=value`, `name:value` 형태의 단어에서 값이 토큰 형태이면 값만 가린다.
fn mask_assigned_value(word: &str) -> String {
    match word.rfind(&ASSIGN_SEPARATORS[..])
    {
        Some(pos) if looks_like_secret(&word[pos + 1..]) => format!("{}{}", &word[..=pos], MASK),
        _ => String::from(word),
    }
}

/// 자유 텍스트에서 토큰 형태의 단어와 Bearer 다음 단어를 가린다. 공백은 원래대로 유지한다.
pub fn mask_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut after_bearer = false;
    for piece in text.split_inclusive(char::is_whitespace)
    {
        let word = piece.trim_end_matches(char::is_whitespace);
        let tail = &piece[word.len()..];
        if !word.is_empty() && (after_bearer || looks_like_secret(word))
        {
            out.push_str(MASK);
        }
        else
        {
            out.push_str(&mask_assigned_value(word));
        }
        out.push_str(tail);
        if !word.is_empty()
        {
            after_bearer = trim_punctuation(word).eq_ignore_ascii_case(BEARER);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_word_splits_separators_and_camel_case() {
        assert_eq!(last_word("OPENAI_API_KEY"), "key");
        assert_eq!(last_word("accessToken"), "token");
        assert_eq!(last_word("APIKey"), "key");
        assert_eq!(last_word("X-Auth"), "auth");
        assert_eq!(last_word("keyPath"), "path");
        assert_eq!(last_word("api_key_"), "key");
        assert_eq!(last_word(""), "");
    }

    #[test]
    fn sensitive_names_are_detected() {
        assert!(is_sensitive_name("OPENAI_API_KEY"));
        assert!(is_sensitive_name("GITHUB_TOKEN"));
        assert!(is_sensitive_name("access_token"));
        assert!(is_sensitive_name("authToken"));
        assert!(is_sensitive_name("Authorization"));
        assert!(is_sensitive_name("X-Auth"));
        assert!(!is_sensitive_name("cwd"));
    }

    #[test]
    fn plural_and_compound_names_are_detected() {
        assert!(is_sensitive_name("cookies"));
        assert!(is_sensitive_name("credentials"));
        assert!(is_sensitive_name("apikey"));
    }

    #[test]
    fn names_not_ending_in_secret_word_are_kept() {
        assert!(!is_sensitive_name("keyPath"));
        assert!(!is_sensitive_name("author"));
        assert!(!is_sensitive_name("authMode"));
        assert!(!is_sensitive_name("tokenType"));
    }

    #[test]
    fn secret_shapes_are_detected() {
        assert!(looks_like_secret("sk-proj-abcdefghijklmnopqrstuvwxyz"));
        assert!(looks_like_secret("\"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij\","));
        assert!(!looks_like_secret("sk-short"));
        assert!(!looks_like_secret("/home/user/project"));
    }

    #[test]
    fn bearer_value_and_keys_are_masked_in_text() {
        let text = "Authorization: Bearer abc.def key=sk-abcdefghijklmnopqrstuvwxyz\nnext line";
        assert_eq!(mask_text(text), "Authorization: Bearer *** key=***\nnext line");
    }

    #[test]
    fn plain_text_is_unchanged() {
        let text = "  thread started in /home/user/proj  \r\n";
        assert_eq!(mask_text(text), text);
    }
}
