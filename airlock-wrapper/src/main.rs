//! Airlock for Claude Code - 공식 확장의 claudeCode.claudeProcessWrapper 로 지정되는 wrapper.
//!
//! 호출 정보를 기록한 뒤 CLI 를 실행한다. cwd 가 airlock shadow 디렉터리인 세션만 메타데이터에 따라 인자를 보정하고,
//! 그 외의 세션과 서브커맨드는 인자를 수정하지 않고 그대로 전달한다.
//! stdout/stderr 는 공식 확장과 CLI 의 통신 채널이므로 이 프로세스는 절대 출력하지 않는다.

mod core;
mod launch;
mod probe;
mod shadow;

use std::ffi::OsString;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::launch::adapter::{self, EXIT_LAUNCH_FAILURE};
use crate::launch::model::InvocationKind;
use crate::launch::service;

/// airlock 프록시 MCP 서버가 뜰 때까지 기다리는 최대 시간.
/// 창을 다시 열 때 복원된 세션이 airlock 확장 활성화보다 먼저 시작되는 경우를 흡수한다.
const MCP_WAIT_TIMEOUT: Duration = Duration::from_secs(20);

/// airlock shadow 세션이면 메타데이터에 따라 인자를 보정하고, 아니면 원래 인자를 그대로 반환한다.
/// 메타데이터를 읽지 못하거나 MCP 서버가 준비되지 않아도 세션 실행은 계속되어야 하므로 기록만 한다.
fn session_args(args: &[OsString], cwd: &Path) -> Vec<OsString> {
    match shadow::adapter::load_for_cwd(cwd)
    {
        Ok(Some(metadata)) =>
        {
            if shadow::service::has_disallowed_tools(args)
            {
                log::warn!("--disallowedTools already present; airlock appends another one");
            }
            let injected = shadow::service::inject(args, &metadata);
            log::info!("airlock session remote={}{} final_args ({}):", metadata.remote_authority, metadata.remote_path, injected.len());
            for line in probe::service::describe_args(&injected)
            {
                log::info!("{}", line);
            }
            if !metadata.mcp_config_path.is_empty()
            {
                let started = Instant::now();
                let ready = shadow::adapter::wait_for_mcp(Path::new(&metadata.mcp_config_path), MCP_WAIT_TIMEOUT);
                log::info!("airlock mcp ready={} after {}ms", ready, started.elapsed().as_millis());
            }
            injected
        }
        Ok(None) => args.to_vec(),
        Err(err) =>
        {
            log::warn!("airlock metadata ignored: {}", err);
            args.to_vec()
        }
    }
}

fn main() {
    // 로거 초기화 실패는 무시한다. 로그가 없어도 CLI 실행은 계속되어야 한다.
    let _ = crate::core::logger::init();

    let argv: Vec<OsString> = std::env::args_os().collect();
    let invocation = service::parse_invocation(&argv, |path| path.is_file());
    let cwd = std::env::current_dir().ok();
    let env = probe::service::select_env(std::env::vars());
    probe::service::report(&invocation, cwd.as_deref(), env);

    let cli_args = match (invocation.kind, cwd.as_deref())
    {
        (InvocationKind::Session, Some(dir)) => session_args(&invocation.cli_args, dir),
        _ => invocation.cli_args.clone(),
    };

    let cli = match adapter::resolve_cli(&invocation)
    {
        Ok(path) => path,
        Err(err) =>
        {
            log::error!("{}", err);
            std::process::exit(EXIT_LAUNCH_FAILURE);
        }
    };
    log::info!("launching {}", cli.display());
    std::process::exit(adapter::run(&cli, &cli_args));
}
