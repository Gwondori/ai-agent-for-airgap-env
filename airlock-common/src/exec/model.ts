/**
 * airlock 과 airlock-remote 사이의 명령 실행 계약.
 *
 * airlock(UI 확장 호스트)이 vscode.commands.executeCommand 로 airlock-remote(원격 확장 호스트)를 호출한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

/** airlock-remote 가 등록하는 명령 실행 명령 ID. */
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
