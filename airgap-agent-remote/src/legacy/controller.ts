/**
 * 옛 Airlock 원격 흔적 정리 경계. 로컬 확장의 조사·정리 요청을 처리한다.
 *
 * 정리 대상은 원격 홈의 ~/.airlock/codex 하나이며 경로를 요청으로 받지 않는다. 주인이 살아 있는 옛 exec-server 가 있으면
 * 다른 창이나 PC 가 옛 Airlock 을 쓰는 중이므로 아무것도 지우지 않는다. 주인 없이 남은 exec-server 는 멈춘 뒤 지운다.
 * exec-server 는 Linux 에서 /proc 으로 찾고 실행 파일 경로를 확인한다. 다른 OS 는 pid 파일만 보며, 확인할 수 없으므로 살아 있으면 사용 중으로 본다.
 */

import { lstat, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';
import { logger } from 'airgap-agent-common/logger';

import { classifyServer, isLegacyExecServer, isRunningState, legacyAirlockDir, legacyCodexDir, legacyRunDir, ownerPidOf, parseCommandLine, parsePid, parseStat } from './service';
import type { ServerState } from './service';

const PROC_DIR = '/proc';
const CMDLINE_FILE = 'cmdline';
const STAT_FILE = 'stat';
const LINUX_PLATFORM = 'linux';
const TEXT_ENCODING = 'utf8';
/** 신호 없이 프로세스가 있는지만 확인한다. */
const PROBE_SIGNAL = 0;
const NO_PERMISSION = 'EPERM';
/** 멈추라고 한 뒤 기다리는 시간과 확인 간격. 이 안에 끝나지 않으면 강제로 끝낸다. */
const STOP_WAIT_MS = 3000;
const STOP_POLL_MS = 100;

interface Server {
    pid: number;
    state: ServerState;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readText(file: string): Promise<string | undefined> {
    try {
        return await readFile(file, TEXT_ENCODING);
    } catch {
        return undefined;
    }
}

/** 프로세스가 실행 중인지. 끝났지만 거두어지지 않은 프로세스는 실행 중이 아니다. */
async function isRunning(pid: number): Promise<boolean> {
    try {
        process.kill(pid, PROBE_SIGNAL);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== NO_PERMISSION) {
            return false;
        }
    }
    if (process.platform !== LINUX_PLATFORM) {
        return true;
    }
    const stat = parseStat((await readText(path.join(PROC_DIR, String(pid), STAT_FILE))) ?? '');
    return stat ? isRunningState(stat.state) : false;
}

/** pid 파일에서 exec-server pid 별 주인(확장 호스트) pid 를 읽는다. */
async function serverOwners(runDir: string): Promise<Map<number, number>> {
    const owners = new Map<number, number>();
    const names = await readdir(runDir).catch(() => [] as string[]);
    for (const name of names) {
        const owner = ownerPidOf(name);
        const server = owner === undefined ? undefined : parsePid((await readText(path.join(runDir, name))) ?? '');
        if (owner !== undefined && server !== undefined) {
            owners.set(server, owner);
        }
    }
    return owners;
}

/** 실행 중인 옛 exec-server 들을 찾는다. */
async function findServers(home: string): Promise<Server[]> {
    const codexDir = legacyCodexDir(home);
    const owners = await serverOwners(legacyRunDir(home));
    const servers: Server[] = [];
    if (process.platform !== LINUX_PLATFORM) {
        for (const pid of owners.keys()) {
            if (await isRunning(pid)) {
                servers.push({ pid, state: 'inUse' });
            }
        }
        return servers;
    }
    const entries = await readdir(PROC_DIR).catch(() => [] as string[]);
    for (const entry of entries) {
        const pid = parsePid(entry);
        if (pid === undefined || pid === process.pid) {
            continue;
        }
        const commandLine = await readText(path.join(PROC_DIR, entry, CMDLINE_FILE));
        if (commandLine === undefined || !isLegacyExecServer(parseCommandLine(commandLine), codexDir)) {
            continue;
        }
        const stat = parseStat((await readText(path.join(PROC_DIR, entry, STAT_FILE))) ?? '');
        if (stat && !isRunningState(stat.state)) {
            continue;
        }
        const owner = owners.get(pid);
        servers.push({ pid, state: classifyServer(owner, owner !== undefined && (await isRunning(owner)), stat?.parentPid) });
    }
    return servers;
}

/** 디렉터리 안 파일 크기의 합. 심볼릭 링크는 따라가지 않는다. */
async function directorySize(dir: string): Promise<number> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    let total = 0;
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            total += await directorySize(full);
        } else if (entry.isFile()) {
            total += (await lstat(full).catch(() => undefined))?.size ?? 0;
        }
    }
    return total;
}

/** 프로세스를 멈춘다. 기다려도 끝나지 않으면 강제로 끝낸다. 끝났으면 true. */
async function stopProcess(pid: number): Promise<boolean> {
    try {
        process.kill(pid, 'SIGTERM');
    } catch {
        return !(await isRunning(pid));
    }
    const deadline = Date.now() + STOP_WAIT_MS;
    while (Date.now() < deadline) {
        if (!(await isRunning(pid))) {
            return true;
        }
        await delay(STOP_POLL_MS);
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch {
        // 그사이 끝났다.
    }
    await delay(STOP_POLL_MS);
    return !(await isRunning(pid));
}

/** 옛 Codex 디렉터리와 옛 exec-server 상태를 알려 준다. */
export async function legacyRemoteData(): Promise<LegacyRemoteData> {
    const home = os.homedir();
    const dir = legacyCodexDir(home);
    const exists = (await lstat(dir).catch(() => undefined))?.isDirectory() ?? false;
    const servers = await findServers(home);
    const data: LegacyRemoteData = {
        path: dir,
        exists,
        bytes: exists ? await directorySize(dir) : 0,
        inUse: servers.filter((server) => server.state === 'inUse').length,
        orphaned: servers.filter((server) => server.state === 'orphaned').length,
    };
    logger().info(`old Airlock data ${dir}: exists=${data.exists} bytes=${data.bytes} servers in use=${data.inUse} orphaned=${data.orphaned}`);
    return data;
}

/** 주인 없이 남은 옛 exec-server 를 멈추고 옛 Codex 디렉터리를 지운다. 사용 중인 exec-server 가 있으면 아무것도 하지 않는다. */
export async function cleanLegacyRemoteData(): Promise<LegacyRemoteCleanup> {
    const log = logger();
    const home = os.homedir();
    const dir = legacyCodexDir(home);
    const servers = await findServers(home);
    const inUse = servers.filter((server) => server.state === 'inUse');
    if (inUse.length > 0) {
        log.warn(`kept ${dir}: old Codex server(s) still in use (pid ${inUse.map((server) => server.pid).join(', ')})`);
        return { removed: false, stopped: 0, reason: 'The old Airlock is still in use on this host from another window or computer. Remove the old Airlock there first.' };
    }
    let stopped = 0;
    for (const server of servers) {
        if (!(await stopProcess(server.pid))) {
            log.warn(`could not stop old Codex server pid ${server.pid}`);
            return { removed: false, stopped, reason: `Could not stop an old Codex server (process ${server.pid}).` };
        }
        stopped += 1;
        log.info(`stopped old Codex server pid ${server.pid}`);
    }
    try {
        await rm(dir, { recursive: true, force: true });
    } catch (err) {
        log.warn(`could not delete ${dir}: ${err}`);
        return { removed: false, stopped, reason: `Could not delete ${dir}: ${err instanceof Error ? err.message : String(err)}` };
    }
    // ~/.airlock 에 다른 것이 남아 있으면 지우지 않는다.
    await rmdir(legacyAirlockDir(home)).catch(() => undefined);
    log.info(`deleted ${dir}`);
    return { removed: true, stopped };
}
