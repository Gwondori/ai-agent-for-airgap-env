/**
 * airlock 과 airlock-remote 사이의 명령 실행 계약.
 *
 * airlock(UI 확장 호스트)이 vscode.commands.executeCommand 로 airlock-remote(원격 확장 호스트)를 호출한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

/** airlock-remote 가 등록하는 셸 명령 실행 명령 ID. Bash 툴이 사용한다. */
export const EXEC_COMMAND = 'airlock-remote.exec';
/** 계약 버전. 필드 의미가 바뀌면 올리고 양쪽 확장을 함께 배포한다. */
export const EXEC_PROTOCOL_VERSION = 1;

/** 원격 명령 실행 요청. */
export interface ExecRequest {
    version: number;
    /** 셸에 -c 로 넘길 명령 문자열. */
    command: string;
    /** 원격 작업 디렉터리 (POSIX 절대경로). */
    cwd: string;
    /** 이 시간을 넘기면 프로세스 그룹을 종료한다. */
    timeoutMs: number;
    /** stdout, stderr 각각 보관할 최대 바이트 수. 넘는 부분은 버린다. */
    maxOutputBytes: number;
}

/** airlock-remote 가 등록하는 상태 확인 명령 ID. airlock 이 설치 여부와 버전을 확인해 자동 설치·업데이트한다. */
export const PING_COMMAND = 'airlock-remote.ping';

/** 상태 확인 응답. */
export interface RemotePing {
    /** airlock-remote 확장 버전. */
    version: string;
    /** 이 계약 버전. */
    protocolVersion: number;
}

/** airlock-remote 가 등록하는 ripgrep 실행 명령 ID. Glob, Grep 툴이 사용한다. */
export const RIPGREP_COMMAND = 'airlock-remote.ripgrep';

/**
 * ripgrep 실행 요청. 셸을 거치지 않고 원격 VS Code Server 에 포함된 rg 를 인자 배열 그대로 실행한다.
 * 결과는 ExecResult 로 반환한다. rg 종료 코드 1 은 일치 항목 없음을 뜻한다.
 */
export interface RipgrepRequest {
    version: number;
    /** rg 에 넘길 인자. 셸 해석 없이 그대로 전달된다. */
    args: string[];
    /** 원격 작업 디렉터리 (POSIX 절대경로). */
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
}

/** 원격 명령 실행 결과. */
export interface ExecResult {
    stdout: string;
    stderr: string;
    /** 정상 종료 시 종료 코드. 시그널로 종료되었거나 실행하지 못했으면 null. */
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    /** 출력이 maxOutputBytes 를 넘어 잘렸는지 여부. */
    truncated: boolean;
    /** 실행 자체가 실패한 경우의 오류 메시지. */
    error?: string;
}

/** 실행하지 못한 경우의 결과를 만든다. */
export function failedExecResult(error: string): ExecResult {
    return { stdout: '', stderr: '', exitCode: null, signal: null, timedOut: false, truncated: false, error };
}
