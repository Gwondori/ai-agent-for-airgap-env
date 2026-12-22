/**
 * 옛 Airlock 원격 흔적 정리 로직. 순수 함수로만 구성하여 프로세스와 파일시스템 없이 테스트한다.
 *
 * 옛 원격 확장은 ~/.airlock/codex/<확장 버전>/<플랫폼>/codex 로 exec-server 를 띄우고, run/<확장 호스트 pid>.pid 에 그 pid 를 적었다.
 * exec-server 는 확장 호스트의 자식이므로, 확장 호스트가 끝나면 부모가 init(1)으로 바뀐 채 남는다(실제 원격에서 확인).
 * 주인이 살아 있는 exec-server 는 다른 창이나 PC 가 쓰는 중이므로 정리하지 않는다.
 */

import { posix } from 'node:path';

import { parsePid } from '../core/process/service';

/** 원격 홈 아래 옛 Airlock 디렉터리와 그 안의 Codex 디렉터리, exec-server pid 파일 디렉터리. */
const AIRLOCK_DIR = '.airlock';
const CODEX_DIR = 'codex';
const RUN_DIR = 'run';
const PID_FILE_EXTENSION = '.pid';
const EXEC_SERVER_ARGUMENT = 'exec-server';
/** 고아 프로세스를 넘겨받는 init 의 pid. */
const INIT_PID = 1;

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
