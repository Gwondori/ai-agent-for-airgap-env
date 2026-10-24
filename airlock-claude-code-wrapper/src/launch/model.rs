//! 실행 요청을 표현하는 모델. 다른 레이어에 의존하지 않는다.

use std::ffi::OsString;
use std::path::PathBuf;

/// wrapper 가 받은 호출의 종류.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InvocationKind {
    /// stream-json 으로 통신하는 채팅 세션 실행.
    Session,
    /// auth status, design-login 등 단발성 서브커맨드.
    Subcommand,
}

/// wrapper 가 받은 argv 를 해석한 결과.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    /// 공식 확장이 넘겨준 번들 CLI 경로. 없으면 PATH 에서 찾아야 한다.
    pub cli_path: Option<PathBuf>,
    /// CLI 에 그대로 전달할 인자.
    pub cli_args: Vec<OsString>,
    pub kind: InvocationKind,
}
