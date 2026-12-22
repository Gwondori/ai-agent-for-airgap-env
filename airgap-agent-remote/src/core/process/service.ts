/**
 * 프로세스 목록 해석. /proc 과 ps 출력을 ProcessEntry 로 바꾼다.
 */

import type { ProcessEntry } from './model';

/** /proc/<pid>/cmdline 의 인자 구분 문자. */
const COMMAND_LINE_SEPARATOR = '\0';
/** `ps -o pid=,ppid=,pgid=,stat=,args=` 한 줄. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/;
/** 끝난 프로세스 상태. Z 는 끝났지만 부모가 아직 거두지 않은 상태, X 는 죽은 상태다. */
const ZOMBIE_STATE = 'Z';
const DEAD_STATE = 'X';

/** pid 문자열(파일 내용 등)을 숫자로 바꾼다. 앞뒤 공백은 무시한다. 양의 정수가 아니면 undefined. */
export function parsePid(text: string | undefined): number | undefined {
    const trimmed = text?.trim();
    if (trimmed === undefined || !/^\d+$/.test(trimmed)) {
        return undefined;
    }
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** /proc/<pid>/cmdline 내용을 인자 목록으로 바꾼다. */
export function parseCommandLine(raw: string): string[] {
    return raw.split(COMMAND_LINE_SEPARATOR).filter((arg, index, all) => arg !== '' || index < all.length - 1);
}

/**
 * /proc/<pid>/stat 내용에서 상태, 부모 pid, 프로세스 그룹 ID 를 읽는다. 형식이 다르면 undefined.
 * 프로세스 이름에 공백이나 괄호가 있어도 마지막 `)` 뒤를 읽는다. 그 뒤 필드는 상태, 부모 pid, 그룹 ID 순이다.
 */
export function parseProcStat(stat: string): { state: string; parentPid: number; groupId: number } | undefined {
    const end = stat.lastIndexOf(')');
    if (end < 0) {
        return undefined;
    }
    const fields = stat.slice(end + 1).trim().split(/\s+/);
    const state = fields[0];
    // 커널 스레드나 WSL 의 init 처럼 부모 pid 나 그룹 ID 가 0 인 프로세스도 있다.
    const parentPid = fields[1] === '0' ? 0 : parsePid(fields[1]);
    const groupId = fields[2] === '0' ? 0 : parsePid(fields[2]);
    return !state || parentPid === undefined || groupId === undefined ? undefined : { state, parentPid, groupId };
}

/** `ps -o pid=,ppid=,pgid=,stat=,args=` 출력 한 줄을 읽는다. 인자는 공백으로 나눈다. 형식이 다르면 undefined. */
export function parsePsLine(line: string): ProcessEntry | undefined {
    const match = PS_LINE.exec(line);
    if (!match) {
        return undefined;
    }
    const pid = parsePid(match[1]);
    if (pid === undefined) {
        return undefined;
    }
    return { pid, parentPid: Number(match[2]), groupId: Number(match[3]), state: match[4].charAt(0), args: match[5].trim().split(/\s+/).filter((arg) => arg !== '') };
}

/** 실행 중인 상태인지. 끝났지만 거두어지지 않은 프로세스(Z)와 죽은 프로세스(X)는 실행 중이 아니다. */
export function isRunningState(state: string): boolean {
    return state !== ZOMBIE_STATE && state !== DEAD_STATE;
}
