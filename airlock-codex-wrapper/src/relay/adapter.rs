//! OS 프로세스 실행과 stdio 중계 어댑터.
//!
//! stdio 내용을 기록하고 바꿔야 하므로 Unix 에서도 exec 로 교체하지 않고 자식 프로세스로 실행한다.
//! 방향마다 스레드를 둔다. JSON-RPC 방향(stdin, stdout)은 줄 단위로 전달자에 넘기고, stderr 는 바이트를 그대로 전달한다.
//! 어느 방향이든 전달을 먼저 하고 기록은 뒤에 한다.
//! Unix 에서 wrapper 가 강제 종료되면 자식 stdin 파이프가 닫히므로 stdio 서버인 CLI 는 EOF 를 받고 종료한다.
//! Windows 는 Job Object 로 자식 수명을 wrapper 에 묶는다.

use std::ffi::OsString;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::thread;

use super::model::{Direction, Forwarded, LineForwarder, PumpStats};
use super::service::{self, LineSplitter};

/// CLI 를 실행하지 못했을 때의 종료 코드 (셸 관례의 command not found).
pub const EXIT_LAUNCH_FAILURE: i32 = 127;

/// 시그널로 종료된 자식의 종료 코드 기준값 (셸 관례의 128 + 시그널 번호).
#[cfg(unix)]
const SIGNAL_EXIT_BASE: i32 = 128;

/// 한 번에 읽는 최대 바이트 수.
const PUMP_BUFFER_SIZE: usize = 64 * 1024;

/// 바꾼 줄과 버린 줄의 기록 표시.
const REWRITTEN_NOTE: &str = "rewritten";
const DROPPED_NOTE: &str = "dropped";

/// 원본을 끝까지 읽어 대상에 그대로 쓰고, 줄 단위 복사본을 기록한다.
///
/// 기록보다 전달을 먼저 하여 로그 처리가 통신을 늦추지 않게 한다.
/// 대상에 쓰지 못하면(상대가 종료됨) 중단한다. 반환 시 대상을 닫는다.
pub fn pump<R: Read, W: Write>(mut src: R, mut dst: W, direction: Direction) -> PumpStats {
    let mut buffer = vec![0u8; PUMP_BUFFER_SIZE];
    let mut splitter = LineSplitter::default();
    let mut stats = PumpStats::default();
    loop
    {
        let read = match src.read(&mut buffer)
        {
            Ok(0) => break,
            Ok(read) => read,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) =>
            {
                log::warn!("{} read failed: {}", direction.label(), err);
                break;
            }
        };
        let chunk = &buffer[..read];
        if let Err(err) = dst.write_all(chunk).and_then(|_| dst.flush())
        {
            log::warn!("{} write failed: {}", direction.label(), err);
            break;
        }
        stats.bytes += read as u64;
        for line in splitter.push(chunk)
        {
            record_line(direction, &line, &mut stats, None);
        }
    }
    if let Some(rest) = splitter.finish()
    {
        record_line(direction, &rest, &mut stats, None);
    }
    log::info!("{} closed bytes={} lines={}", direction.label(), stats.bytes, stats.lines);
    stats
}

/// 원본을 줄 단위로 모아 전달자에 넘기고, 실제로 보낸 줄을 기록한다.
///
/// 줄 끝을 만날 때까지 모아서 넘기므로 줄 단위 JSON-RPC 방향에만 쓴다.
/// 대상에 쓰지 못하면(상대가 종료됨) 중단한다. 반환 시 대상을 닫는다.
pub fn pump_lines<R: Read, W: Write, F: LineForwarder>(mut src: R, mut dst: W, direction: Direction, mut forwarder: F) -> PumpStats {
    let mut buffer = vec![0u8; PUMP_BUFFER_SIZE];
    let mut splitter = LineSplitter::default();
    let mut stats = PumpStats::default();
    'read: loop
    {
        let read = match src.read(&mut buffer)
        {
            Ok(0) => break,
            Ok(read) => read,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) =>
            {
                log::warn!("{} read failed: {}", direction.label(), err);
                break;
            }
        };
        stats.bytes += read as u64;
        for line in splitter.push(&buffer[..read])
        {
            if !forward_line(&mut forwarder, &line, &mut dst, direction, &mut stats)
            {
                break 'read;
            }
        }
    }
    if let Some(rest) = splitter.finish()
    {
        forward_line(&mut forwarder, &rest, &mut dst, direction, &mut stats);
    }
    log::info!("{} closed bytes={} lines={}", direction.label(), stats.bytes, stats.lines);
    stats
}

/// 한 줄을 전달자로 보내고 결과를 기록한다. 대상에 쓰지 못하면 false 를 반환한다.
fn forward_line<W: Write, F: LineForwarder>(forwarder: &mut F, line: &[u8], dst: &mut W, direction: Direction, stats: &mut PumpStats) -> bool {
    let result = forwarder.forward(line, dst).and_then(|forwarded| dst.flush().map(|_| forwarded));
    match result
    {
        Ok(Forwarded::Passed) => record_line(direction, line, stats, None),
        Ok(Forwarded::Rewritten(sent)) => record_line(direction, &sent, stats, Some(REWRITTEN_NOTE)),
        Ok(Forwarded::Dropped) => record_line(direction, line, stats, Some(DROPPED_NOTE)),
        Err(err) =>
        {
            log::warn!("{} write failed: {}", direction.label(), err);
            return false;
        }
    }
    true
}

/// 빈 줄을 제외하고 한 줄을 기록한다. 바꾸거나 버린 줄은 표시를 붙인다.
fn record_line(direction: Direction, line: &[u8], stats: &mut PumpStats, note: Option<&str>) {
    let line = service::trim_line_end(line);
    if line.iter().all(u8::is_ascii_whitespace)
    {
        return;
    }
    stats.lines += 1;
    match note
    {
        Some(note) => log::info!("{} #{} ({}) {}", direction.label(), stats.lines, note, service::render_line(line)),
        None => log::info!("{} #{} {}", direction.label(), stats.lines, service::render_line(line)),
    }
}

/// CLI 를 실행해 stdio 를 중계하고 CLI 의 종료 코드를 반환한다.
///
/// `to_cli` 는 확장 -> CLI 줄을, `from_cli` 는 CLI -> 확장 줄을 전달한다. stderr 는 그대로 전달한다.
pub fn run<F, G>(cli: &Path, args: &[OsString], to_cli: F, from_cli: G) -> i32
where
    F: LineForwarder + Send + 'static,
    G: LineForwarder + Send + 'static,
{
    #[cfg(windows)]
    let job = job::KillOnCloseJob::create();
    #[cfg(windows)]
    if job.is_none()
    {
        log::warn!("job object unavailable; child may outlive the wrapper");
    }

    let mut command = Command::new(cli);
    command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    prepare(&mut command);
    let mut child = match command.spawn()
    {
        Ok(child) => child,
        Err(err) =>
        {
            log::error!("spawn failed: {}: {}", cli.display(), err);
            return EXIT_LAUNCH_FAILURE;
        }
    };
    log::info!("child pid={}", child.id());

    #[cfg(windows)]
    if let Some(job) = &job
    {
        if !job.assign(&child)
        {
            log::warn!("failed to assign child pid={} to job object", child.id());
        }
    }

    let (Some(child_stdin), Some(child_stdout), Some(child_stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
        log::error!("child stdio pipes unavailable");
        let _ = child.kill();
        return EXIT_LAUNCH_FAILURE;
    };

    // 확장 -> CLI 방향은 wrapper stdin 이 닫히기 전까지 읽기에서 대기하므로 join 하지 않는다.
    let _to_cli = thread::spawn(move || pump_lines(std::io::stdin(), child_stdin, Direction::ToCli, to_cli));
    let from_cli = thread::spawn(move || pump_lines(child_stdout, std::io::stdout(), Direction::FromCli, from_cli));
    let cli_stderr = thread::spawn(move || pump(child_stderr, std::io::stderr(), Direction::CliStderr));

    let code = match child.wait()
    {
        Ok(status) => exit_code(status),
        Err(err) =>
        {
            log::error!("wait failed: {}", err);
            EXIT_LAUNCH_FAILURE
        }
    };
    // CLI 출력을 확장에 모두 전달한 뒤 종료한다.
    let _ = from_cli.join();
    let _ = cli_stderr.join();
    log::info!("child exited code={}", code);
    code
}

/// 자식 종료 상태를 종료 코드로 바꾼다.
fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code()
    {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;

        if let Some(signal) = status.signal()
        {
            return SIGNAL_EXIT_BASE + signal;
        }
    }
    EXIT_LAUNCH_FAILURE
}

/// OS 별 실행 옵션을 지정한다.
#[cfg(windows)]
fn prepare(command: &mut Command) {
    use std::os::windows::process::CommandExt;

    command.creation_flags(console::child_creation_flags());
}

/// OS 별 실행 옵션을 지정한다.
#[cfg(not(windows))]
fn prepare(_command: &mut Command) {}

/// 콘솔 창 처리.
///
/// 공식 확장은 wrapper 를 창 없이 실행하므로 wrapper 에는 콘솔이 없다. 이 상태에서 콘솔 프로그램인 CLI 를 그냥 실행하면
/// Windows 가 새 콘솔 창을 띄우므로 CREATE_NO_WINDOW 를 지정한다. 터미널에서 직접 실행한 경우에는 콘솔을 그대로 물려준다.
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
    use std::io;

    use super::*;

    /// 받은 줄을 그대로 쓰는 전달자.
    struct PassThrough;

    impl LineForwarder for PassThrough {
        fn forward(&mut self, line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded> {
            dst.write_all(line)?;
            Ok(Forwarded::Passed)
        }
    }

    /// `drop` 이 들어간 줄은 버리고, 나머지는 앞에 `>` 를 붙여 쓰는 전달자.
    struct MarkOrDrop;

    impl LineForwarder for MarkOrDrop {
        fn forward(&mut self, line: &[u8], dst: &mut dyn Write) -> io::Result<Forwarded> {
            if line.windows(4).any(|word| word == b"drop")
            {
                return Ok(Forwarded::Dropped);
            }
            let mut sent = b">".to_vec();
            sent.extend_from_slice(line);
            dst.write_all(&sent)?;
            Ok(Forwarded::Rewritten(sent))
        }
    }

    #[test]
    fn pump_forwards_bytes_unchanged() {
        let input = b"{\"id\":1,\"method\":\"initialize\"}\r\n{\"id\":2}\npartial".to_vec();
        let mut output: Vec<u8> = Vec::new();
        let stats = pump(input.as_slice(), &mut output, Direction::CliStderr);
        assert_eq!(output, input);
        assert_eq!(stats, PumpStats { bytes: input.len() as u64, lines: 3 });
    }

    #[test]
    fn blank_lines_are_not_counted() {
        let mut output: Vec<u8> = Vec::new();
        let stats = pump(b"\n  \n{}\n".as_slice(), &mut output, Direction::CliStderr);
        assert_eq!(stats.lines, 1);
    }

    #[test]
    fn pump_lines_keeps_line_ends_and_partial_tail() {
        let input = b"{\"id\":1,\"method\":\"initialize\"}\r\n{\"id\":2}\npartial".to_vec();
        let mut output: Vec<u8> = Vec::new();
        let stats = pump_lines(input.as_slice(), &mut output, Direction::ToCli, PassThrough);
        assert_eq!(output, input);
        assert_eq!(stats, PumpStats { bytes: input.len() as u64, lines: 3 });
    }

    #[test]
    fn pump_lines_applies_rewrites_and_drops() {
        let mut output: Vec<u8> = Vec::new();
        let stats = pump_lines(b"one\ndrop me\ntwo\n".as_slice(), &mut output, Direction::FromCli, MarkOrDrop);
        assert_eq!(output, b">one\n>two\n".to_vec());
        assert_eq!(stats.lines, 3);
    }

    #[cfg(unix)]
    #[test]
    fn missing_cli_returns_launch_failure() {
        assert_eq!(run(Path::new("/nonexistent/codex"), &[], PassThrough, PassThrough), EXIT_LAUNCH_FAILURE);
    }
}
