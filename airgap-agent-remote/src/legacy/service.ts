/**
 * 옛 Airlock 원격 흔적 정리 로직. 순수 함수로만 구성하여 프로세스와 파일시스템 없이 테스트한다.
 *
 * 옛 원격 확장은 ~/.airlock/codex/<확장 버전>/<플랫폼>/codex 로 exec-server 를 띄우고, run/<확장 호스트 pid>.pid 에 그 pid 를 적었다.
 * exec-server 는 확장 호스트의 자식이므로, 확장 호스트가 끝나면 부모가 init(1)으로 바뀐 채 남는다(실제 원격에서 확인).
 * 주인이 살아 있는 exec-server 는 다른 창이나 PC 가 쓰는 중이므로 정리하지 않는다.
 */

import { posix } from 'node:path';

/** 원격 홈 아래 옛 Airlock 디렉터리와 그 안의 Codex 디렉터리, exec-server pid 파일 디렉터리. */
const AIRLOCK_DIR = '.airlock';
const CODEX_DIR = 'codex';
const RUN_DIR = 'run';
const PID_FILE_EXTENSION = '.pid';
const EXEC_SERVER_ARGUMENT = 'exec-server';
/** /proc/<pid>/cmdline 의 인자 구분 문자. */
const COMMAND_LINE_SEPARATOR = '\0';
/** 고아 프로세스를 넘겨받는 init 의 pid. */
const INIT_PID = 1;
/** /proc/<pid>/stat 의 프로세스 상태 중 끝난 상태. */
const ZOMBIE_STATE = 'Z';
const DEAD_STATE = 'X';

/** 옛 Airlock 디렉터리(~/.airlock). Codex 디렉터리를 지운 뒤 비어 있으면 지운다. */
export function legacyAirlockDir(home: string): string {
    return posix.join(home, AIRLOCK_DIR);
}

/** 옛 Codex 디렉터리(~/.airlock/codex). 정리 대상이다. */
export function legacyCodexDir(home: string): string {
    return posix.join(legacyAirlockDir(home), CODEX_DIR);
}

/** exec-server pid 파일 디렉터리. */
export function legacyRunDir(home: string): string {
    return posix.join(legacyCodexDir(home), RUN_DIR);
}

/** pid 파일 이름에서 주인(확장 호스트) pid 를 꺼낸다. 형식이 다르면 undefined. */
export function ownerPidOf(fileName: string): number | undefined {
    return fileName.endsWith(PID_FILE_EXTENSION) ? parsePid(fileName.slice(0, -PID_FILE_EXTENSION.length)) : undefined;
}

/** pid 문자열(파일 내용 등)을 숫자로 바꾼다. 양의 정수가 아니면 undefined. */
export function parsePid(text: string): number | undefined {
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) {
        return undefined;
    }
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** /proc/<pid>/cmdline 내용을 인자 목록으로 바꾼다. */
export function parseCommandLine(raw: string): string[] {
    const args = raw.split(COMMAND_LINE_SEPARATOR);
    if (args.length > 0 && args[args.length - 1] === '') {
        args.pop();
    }
    return args;
}

/** /proc/<pid>/stat 에서 쓰는 값. state 는 한 글자 상태(Z: 끝났지만 거두어지지 않음)다. */
export interface ProcessStat {
    state: string;
    parentPid: number | undefined;
}

/** /proc/<pid>/stat 내용을 읽는다. 프로세스 이름에 공백이나 괄호가 있어도 마지막 `)` 뒤를 읽는다. 형식이 다르면 undefined. */
export function parseStat(stat: string): ProcessStat | undefined {
    const end = stat.lastIndexOf(')');
    if (end < 0) {
        return undefined;
    }
    // `)` 뒤 첫 필드는 상태, 둘째가 부모 pid 다.
    const fields = stat.slice(end + 1).trim().split(/\s+/);
    return fields[0] ? { state: fields[0], parentPid: fields.length > 1 ? parsePid(fields[1]) : undefined } : undefined;
}

/** 실행 중인 프로세스 상태인지. 끝났지만 아직 거두어지지 않은 프로세스(Z)와 죽은 프로세스(X)는 실행 중이 아니다. */
export function isRunningState(state: string): boolean {
    return state !== ZOMBIE_STATE && state !== DEAD_STATE;
}

/** 실행 파일이 옛 Codex 디렉터리 안에 있는 exec-server 인지. pid 가 다른 프로세스에 재사용된 경우 건드리지 않기 위해 쓴다. */
export function isLegacyExecServer(args: readonly string[], codexDir: string): boolean {
    const executable = args[0];
    return executable !== undefined && executable.startsWith(`${codexDir}/`) && args.includes(EXEC_SERVER_ARGUMENT);
}

/** exec-server 하나의 상태. inUse: 주인이 살아 있음, orphaned: 주인 없이 남음. */
export type ServerState = 'inUse' | 'orphaned';

/**
 * exec-server 의 주인이 살아 있는지 판단한다.
 * pid 파일의 주인 pid 를 먼저 보고, pid 파일이 없으면 부모 pid 로 본다(부모가 init 이면 주인이 끝난 것이다).
 */
export function classifyServer(fileOwnerPid: number | undefined, fileOwnerAlive: boolean, parentPid: number | undefined): ServerState {
    if (fileOwnerPid !== undefined) {
        return fileOwnerAlive ? 'inUse' : 'orphaned';
    }
    return parentPid === INIT_PID ? 'orphaned' : 'inUse';
}
