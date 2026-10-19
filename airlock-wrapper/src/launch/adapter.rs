//! OS 프로세스 실행 어댑터.
//!
//! Unix 는 exec 로 프로세스를 교체하여 시그널과 수명을 CLI 에 그대로 넘긴다.
//! Windows 는 exec 가 없으므로 Job Object 로 자식 수명을 wrapper 에 묶는다.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::model::Invocation;
use super::service::CLI_STEM;

/// CLI 를 실행하지 못했을 때의 종료 코드 (셸 관례의 command not found).
pub const EXIT_LAUNCH_FAILURE: i32 = 127;

/// 실행할 CLI 경로를 지정하는 환경변수 이름. 공식 확장이 넘긴 번들 CLI 대신 별도 설치한 CLI 를 쓸 때 지정한다.
pub const CLI_PATH_ENV: &str = "AIRLOCK_CLI_PATH";

/// 실행할 CLI 경로를 결정한다.
///
/// 우선순위는 환경변수 지정 경로, 공식 확장이 넘긴 번들 CLI 경로, PATH 검색 순이다.
/// 환경변수 경로가 파일이 아니면 경고만 남기고 다음 순위를 사용한다.
pub fn resolve_cli(invocation: &Invocation, override_path: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(path) = override_path.filter(|path| !path.as_os_str().is_empty())
    {
        if path.is_file()
        {
            return Ok(path);
        }
        log::warn!("{}={} is not a file; ignored", CLI_PATH_ENV, path.display());
    }
    match &invocation.cli_path
    {
        Some(path) => Ok(path.clone()),
        None => which::which(CLI_STEM).map_err(|err| format!("'{}' not found in PATH: {}", CLI_STEM, err)),
    }
}

/// CLI 를 실행하고 종료 코드를 반환한다. Unix 에서는 성공 시 반환하지 않는다.
#[cfg(unix)]
pub fn run(cli: &Path, args: &[OsString]) -> i32 {
    use std::os::unix::process::CommandExt;

    let err = Command::new(cli).args(args).exec();
    log::error!("exec failed: {}: {}", cli.display(), err);
    EXIT_LAUNCH_FAILURE
}

/// CLI 를 실행하고 종료 코드를 반환한다.
#[cfg(windows)]
pub fn run(cli: &Path, args: &[OsString]) -> i32 {
    use std::os::windows::process::CommandExt;

    let job = job::KillOnCloseJob::create();
    if job.is_none()
    {
        log::warn!("job object unavailable; child may outlive the wrapper");
    }

    let mut child = match Command::new(cli).args(args).creation_flags(console::child_creation_flags()).spawn()
    {
        Ok(child) => child,
        Err(err) =>
        {
            log::error!("spawn failed: {}: {}", cli.display(), err);
            return EXIT_LAUNCH_FAILURE;
        }
    };

    if let Some(job) = &job
    {
        if !job.assign(&child)
        {
            log::warn!("failed to assign child pid={} to job object", child.id());
        }
    }

    match child.wait()
    {
        Ok(status) => status.code().unwrap_or(EXIT_LAUNCH_FAILURE),
        Err(err) =>
        {
            log::error!("wait failed: {}", err);
            EXIT_LAUNCH_FAILURE
        }
    }
}

/// 콘솔 창 처리.
///
/// 공식 확장은 wrapper 를 창 없이 실행하므로 wrapper 에는 콘솔이 없다. 이 상태에서 콘솔 프로그램인 CLI 를 그냥 실행하면
/// Windows 가 새 콘솔 창을 띄우므로 CREATE_NO_WINDOW 를 지정한다. 터미널에서 직접 실행한 경우에는 콘솔을 그대로 물려준다.
/// 표준 입출력 핸들은 어느 경우에도 상속되므로 공식 확장과의 stream-json 통신에는 영향이 없다.
#[cfg(windows)]
mod console {
    use windows_sys::Win32::System::Console::GetConsoleWindow;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    pub fn child_creation_flags() -> u32 {
        // SAFETY: 인자 없이 현재 프로세스의 콘솔 창 핸들만 조회한다.
        let has_console = !unsafe { GetConsoleWindow() }.is_null();
        if has_console
        {
            0
        }
        else
        {
            CREATE_NO_WINDOW
        }
    }
}

/// wrapper 가 종료되면(강제 종료 포함) 소속 프로세스를 모두 종료시키는 Job Object.
#[cfg(windows)]
mod job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct KillOnCloseJob {
        handle: HANDLE,
    }

    impl KillOnCloseJob {
        pub fn create() -> Option<Self> {
            // SAFETY: 보안 속성과 이름 없이 익명 Job Object 를 생성한다.
            let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if handle.is_null()
            {
                return None;
            }

            // SAFETY: 구조체는 모든 필드가 0 일 때 유효한 POD 이다.
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;

            // SAFETY: handle 은 위에서 생성한 유효한 핸들이며 info 는 size 바이트 크기이다.
            let ok = unsafe { SetInformationJobObject(handle, JobObjectExtendedLimitInformation, &info as *const _ as *const c_void, size) };
            if ok == 0
            {
                // SAFETY: 생성에 성공한 핸들을 한 번만 닫는다.
                unsafe { CloseHandle(handle) };
                return None;
            }
            Some(Self { handle })
        }

        pub fn assign(&self, child: &Child) -> bool {
            // SAFETY: 두 핸들 모두 이 함수 호출 동안 유효하다.
            unsafe { AssignProcessToJobObject(self.handle, child.as_raw_handle() as HANDLE) != 0 }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            // SAFETY: create() 에서 얻은 핸들을 소유하고 있으며 한 번만 닫는다.
            unsafe { CloseHandle(self.handle) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch::model::InvocationKind;

    #[test]
    fn explicit_cli_path_is_used_as_is() {
        let invocation = Invocation { cli_path: Some(PathBuf::from("/opt/claude")), cli_args: Vec::new(), kind: InvocationKind::Subcommand };
        assert_eq!(resolve_cli(&invocation, None), Ok(PathBuf::from("/opt/claude")));
    }

    #[test]
    fn existing_override_path_takes_precedence() {
        let invocation = Invocation { cli_path: Some(PathBuf::from("/opt/claude")), cli_args: Vec::new(), kind: InvocationKind::Subcommand };
        let override_path = std::env::current_exe().expect("current exe");
        assert_eq!(resolve_cli(&invocation, Some(override_path.clone())), Ok(override_path));
    }

    #[test]
    fn missing_or_empty_override_path_is_ignored() {
        let invocation = Invocation { cli_path: Some(PathBuf::from("/opt/claude")), cli_args: Vec::new(), kind: InvocationKind::Subcommand };
        assert_eq!(resolve_cli(&invocation, Some(PathBuf::from("/missing/claude"))), Ok(PathBuf::from("/opt/claude")));
        assert_eq!(resolve_cli(&invocation, Some(PathBuf::new())), Ok(PathBuf::from("/opt/claude")));
    }
}
