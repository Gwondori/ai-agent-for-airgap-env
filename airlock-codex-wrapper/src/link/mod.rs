//! 채팅 파일 링크 도메인.
//!
//! 모델이 답변에 쓰는 원격 절대경로 파일 링크를 로컬 대리 파일 경로로 바꾼다. 대리 파일이 편집기에 열리면 airlock 확장이 원격 파일로 바꿔 연다.

pub mod adapter;
pub mod model;
pub mod service;
