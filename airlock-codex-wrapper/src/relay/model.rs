//! 중계 방향과 통계, 줄 전달 계약.

use std::io::{self, Write};

/// 중계 방향.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// 공식 확장 -> CLI (wrapper stdin -> CLI stdin)
    ToCli,
    /// CLI -> 공식 확장 (CLI stdout -> wrapper stdout)
    FromCli,
    /// CLI stderr -> wrapper stderr
    CliStderr,
}

impl Direction {
    /// 로그에 붙는 방향 표시.
    pub fn label(self) -> &'static str {
        match self
        {
            Direction::ToCli => "ext->cli",
            Direction::FromCli => "cli->ext",
            Direction::CliStderr => "cli-err",
        }
    }
}

/// 한 방향의 중계 통계.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PumpStats {
    pub bytes: u64,
    pub lines: u64,
}

/// 한 줄을 처리한 결과.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Forwarded {
    /// 받은 줄을 그대로 썼다.
    Passed,
    /// 바꾼 줄을 썼다. 기록에는 바꾼 내용을 남긴다.
    Rewritten(Vec<u8>),
    /// 대상에 쓰지 않았다.
    Dropped,
}

/// 완성된 한 줄(줄 끝 포함)을 대상에 쓰는 방법.
pub trait LineForwarder {
    /// 줄을 대상에 쓰거나 바꿔 쓰거나 버린다. 줄 앞에 다른 줄을 먼저 써도 된다.
    fn forward(&mut self, line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded>;
}
