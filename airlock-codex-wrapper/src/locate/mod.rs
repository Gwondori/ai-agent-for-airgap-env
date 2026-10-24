//! 실제 codex CLI 탐색 도메인.
//!
//! `chatgpt.cliExecutable` 은 CLI 자체를 바꿔치기하는 설정이라 공식 확장이 번들 CLI 경로를 넘겨주지 않는다.
//! 설정 파일 지정 경로를 먼저 쓰고, 없으면 VS Code 확장 폴더에서 공식 확장의 번들 CLI 를 찾는다.

pub mod adapter;
pub mod model;
pub mod service;
