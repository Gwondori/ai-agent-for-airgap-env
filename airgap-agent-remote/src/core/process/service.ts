/**
 * 프로세스 목록 해석. /proc 과 ps 출력을 ProcessEntry 로 바꾼다.
 */

import type { ProcessEntry } from './model';

/** /proc/<pid>/cmdline 의 인자 구분 문자. */
const COMMAND_LINE_SEPARATOR = '\0';
/** `ps -o pid=,ppid=,pgid=,args=` 한 줄. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;

/** pid 문자열을 숫자로 바꾼다. 양의 정수가 아니면 undefined. */
function toPid(text: string | undefined): number | undefined {
    if (text === undefined || !/^\d+$/.test(text)) {
        return undefined;
    }
    const pid = Number(text);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** /proc/<pid>/cmdline 내용을 인자 목록으로 바꾼다. */
export function parseCommandLine(raw: string): string[] {
    return raw.split(COMMAND_LINE_SEPARATOR).filter((arg, index, all) => arg !== '' || index < all.length - 1);
}

/**
 * /proc/<pid>/stat 내용에서 부모 pid 와 프로세스 그룹 ID 를 읽는다. 형식이 다르면 undefined.
 * 프로세스 이름에 공백이나 괄호가 있어도 마지막 `)` 뒤를 읽는다. 그 뒤 필드는 상태, 부모 pid, 그룹 ID 순이다.
 */
export function parseProcStat(stat: string): { parentPid: number; groupId: number } | undefined {
    const end = stat.lastIndexOf(')');
    if (end < 0) {
        return undefined;
    }
    const fields = stat.slice(end + 1).trim().split(/\s+/);
    const parentPid = fields[1] === '0' ? 0 : toPid(fields[1]);
    const groupId = toPid(fields[2]);
    return parentPid === undefined || groupId === undefined ? undefined : { parentPid, groupId };
}

/** `ps -o pid=,ppid=,pgid=,args=` 출력 한 줄을 읽는다. 인자는 공백으로 나눈다. 형식이 다르면 undefined. */
export function parsePsLine(line: string): ProcessEntry | undefined {
    const match = PS_LINE.exec(line);
    if (!match) {
        return undefined;
    }
    const pid = toPid(match[1]);
    const groupId = toPid(match[3]);
    if (pid === undefined || groupId === undefined) {
        return undefined;
    }
    return { pid, parentPid: Number(match[2]), groupId, args: match[4].trim().split(/\s+/).filter((arg) => arg !== '') };
}
