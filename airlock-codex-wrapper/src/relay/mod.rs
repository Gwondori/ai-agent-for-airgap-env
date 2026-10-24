//! stdio 중계 도메인.
//!
//! 공식 확장과 CLI 사이의 stdin/stdout/stderr 바이트를 그대로 전달하면서, 줄 단위 복사본을 마스킹해 기록한다.

pub mod adapter;
pub mod model;
pub mod service;
