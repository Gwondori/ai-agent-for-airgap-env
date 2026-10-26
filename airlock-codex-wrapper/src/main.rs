//! Airlock for AI Agent - Codex 공식 확장의 `chatgpt.cliExecutable` 로 지정되는 wrapper.
//!
//! 공식 확장이 CLI 를 어떻게 호출하는지(인자, cwd, 환경변수, stdio JSON-RPC)를 기록한다.
//! 실제 CLI 는 설정 파일 또는 VS Code 확장 폴더 탐색으로 찾고, 인자는 그대로 넘긴다.
//! stdio 는 그대로 중계하되, airlock shadow 를 작업 폴더로 쓰는 스레드·턴 요청만 원격 환경으로 바꾸고,
//! 답변의 원격 파일 링크를 로컬 대리 파일 경로로 바꾼다. 대리 파일은 airlock 확장이 원격 파일로 바꿔 연다.
//! stdout/stderr 는 공식 확장과 CLI 의 통신 채널이므로 이 프로세스는 직접 출력하지 않는다.

mod config;
mod core;
mod link;
mod locate;
mod probe;
mod relay;
mod rewrite;
mod session;

use std::ffi::OsString;
use std::sync::mpsc;

use crate::link::model::SharedLinkRoots;
use crate::relay::adapter::EXIT_LAUNCH_FAILURE;
use crate::rewrite::adapter::{RequestRewriter, ResponseFilter};

fn main() {
    let loaded = config::adapter::load();
    // 로거 초기화 실패는 무시한다. 로그가 없어도 CLI 실행은 계속되어야 한다.
    let _ = crate::core::logger::init(loaded.config.log_dir.clone(), loaded.config.log_level.as_deref());

    let argv: Vec<OsString> = std::env::args_os().collect();
    let cwd = std::env::current_dir().ok();
    let env = probe::service::select_env(std::env::vars_os().map(|(name, value)| (name.to_string_lossy().into_owned(), value.to_string_lossy().into_owned())));
    probe::service::report(&argv, cwd.as_deref(), env);
    config::adapter::report(&loaded);

    let own_exe = std::env::current_exe().ok();
    let cli = match locate::adapter::resolve_cli(loaded.config.cli_path.as_deref(), &loaded.config.extensions_dirs, own_exe.as_deref())
    {
        Ok(cli) => cli,
        Err(err) =>
        {
            log::error!("{}", err);
            std::process::exit(EXIT_LAUNCH_FAILURE);
        }
    };
    log::info!("launching {} (source={:?})", cli.path.display(), cli.source);

    let cli_args: Vec<OsString> = argv.into_iter().skip(1).collect();
    let (sender, receiver) = mpsc::channel();
    let link_roots = SharedLinkRoots::default();
    std::process::exit(relay::adapter::run(&cli.path, &cli_args, RequestRewriter::new(receiver, link_roots.clone()), ResponseFilter::new(sender, link_roots)));
}
