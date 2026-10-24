//! 요청 바꿔치기 도메인.
//!
//! airlock shadow 를 작업 폴더로 쓰는 스레드·턴 요청을 원격 환경과 원격 경로로 바꾸고,
//! 그 전에 app-server 에 원격 환경(`environment/add`)을 등록한다.

pub mod adapter;
pub mod model;
pub mod service;
