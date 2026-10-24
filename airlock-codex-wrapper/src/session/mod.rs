//! airlock 세션 메타데이터 도메인.
//!
//! airlock 확장이 shadow 디렉터리 옆에 기록하는 메타데이터로, 그 shadow 를 작업 폴더로 쓰는 요청을 어느 원격 환경으로 보낼지 정한다.

pub mod adapter;
pub mod model;
pub mod service;
