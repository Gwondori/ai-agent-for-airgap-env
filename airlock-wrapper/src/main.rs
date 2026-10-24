//! Airlock for Coding Agents - Claude Code 공식 확장의 claudeCode.claudeProcessWrapper 로 지정되는 wrapper.
//!
//! 호출 정보를 기록한 뒤 CLI 를 실행한다. cwd 가 airlock shadow 디렉터리인 세션만 메타데이터에 따라 인자를 보정하고,
//! 그 외의 세션과 서브커맨드는 인자를 수정하지 않고 그대로 전달한다.
//! stdout/stderr 는 공식 확장과 CLI 의 통신 채널이므로 이 프로세스는 절대 출력하지 않는다.

mod core;
mod launch;
mod probe;
mod shadow;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::launch::adapter::{self, EXIT_LAUNCH_FAILURE};
use crate::launch::model::InvocationKind;
use crate::launch::service;
use crate::shadow::model::SessionMetadata;

/// airlock 프록시 MCP 서버가 뜰 때까지 기다리는 최대 시간.
/// 창을 다시 열 때 복원된 세션이 airlock 확장 활성화보다 먼저 시작되는 경우를 흡수한다.
const MCP_WAIT_TIMEOUT: Duration = Duration::from_secs(20);

/// MCP 서버가 준비될 때까지 기다린 뒤 메타데이터를 다시 읽는다.
///
/// airlock 은 메타데이터를 현재 정책으로 갱신한 뒤 서버를 시작하므로, 서버가 떠 있으면 메타데이터도 최신이다.
/// 창을 다시 열 때 airlock 보다 먼저 시작된 세션도 이렇게 해서 갱신된 정책을 받는다.
/// 다시 읽지 못하면 처음 읽은 메타데이터를 그대로 쓴다.
fn wait_for_fresh_metadata(metadata: SessionMetadata, cwd: &Path) -> SessionMetadata {
    if metadata.mcp_config_path.is_empty()
    {
        return metadata;
    }
    let started = Instant::now();
    let ready = shadow::adapter::wait_for_mcp(Path::new(&metadata.mcp_config_path), MCP_WAIT_TIMEOUT);
    log::info!("airlock mcp ready={} after {}ms", ready, started.elapsed().as_millis());
    match shadow::adapter::load_for_cwd(cwd)
    {
        Ok(Some(fresh)) => fresh,
        Ok(None) => metadata,
        Err(err) =>
        {
            log::warn!("airlock metadata reload failed: {}", err);
            metadata
        }
    }
}

/// airlock shadow 세션이면 메타데이터에 따라 보정한 인자를, 아니면 원래 인자를 반환한다.
/// 메타데이터를 읽지 못하거나 MCP 서버가 준비되지 않아도 세션 실행은 계속되어야 하므로 기록만 한다.
fn session_args(args: &[OsString], cwd: &Path) -> Option<Vec<OsString>> {
    let metadata = match shadow::adapter::load_for_cwd(cwd)
    {
        Ok(Some(metadata)) => wait_for_fresh_metadata(metadata, cwd),
        Ok(None) => return None,
        Err(err) =>
        {
            log::warn!("airlock metadata ignored: {}", err);
            return None;
        }
    };
    if shadow::service::has_disallowed_tools(args)
    {
        log::warn!("--disallowedTools already present; airlock appends another one");
    }
    if shadow::service::has_tools(args) && metadata.builtin_tools.is_some()
    {
        log::warn!("--tools already present; airlock appends its allowlist and the CLI behavior is unverified");
    }
    let injected = shadow::service::inject(args, &metadata);
    log::info!("airlock session remote={}{} final_args ({}):", metadata.remote_authority, metadata.remote_path, injected.len());
    for line in probe::service::describe_args(&injected)
    {
        log::info!("{}", line);
    }
    Some(injected)
}

fn main() {
    // 로거 초기화 실패는 무시한다. 로그가 없어도 CLI 실행은 계속되어야 한다.
    let _ = crate::core::logger::init();

    let argv: Vec<OsString> = std::env::args_os().collect();
    let invocation = service::parse_invocation(&argv, |path| path.is_file());
    let cwd = std::env::current_dir().ok();
    let env = probe::service::select_env(std::env::vars());
    probe::service::report(&invocation, cwd.as_deref(), env);

    let shadow_args = match (invocation.kind, cwd.as_deref())
    {
        (InvocationKind::Session, Some(dir)) => session_args(&invocation.cli_args, dir),
        _ => None,
    };
    let is_shadow_session = shadow_args.is_some();
    let cli_args = shadow_args.unwrap_or_else(|| invocation.cli_args.clone());

    let cli = match adapter::resolve_cli(&invocation, std::env::var_os(adapter::CLI_PATH_ENV).map(PathBuf::from))
    {
        Ok(path) => path,
        Err(err) =>
        {
            log::error!("{}", err);
            std::process::exit(EXIT_LAUNCH_FAILURE);
        }
    };
    if is_shadow_session
    {
        if let Some(dir) = cwd.as_deref()
        {
            // 표시 파일은 airlock 의 자가 점검용이다. 기록에 실패해도 세션은 계속 실행한다.
            if let Err(err) = shadow::adapter::write_session_marker(dir, &cli, &cli_args)
            {
                log::warn!("session marker not written: {}", err);
            }
        }
    }
    log::info!("launching {}", cli.display());
    std::process::exit(adapter::run(&cli, &cli_args));
}
