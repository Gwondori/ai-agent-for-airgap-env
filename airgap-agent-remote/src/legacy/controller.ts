/**
 * Cleanup boundary for old Airlock leftovers on the remote host. Handles the local extension's inspection and cleanup requests.
 *
 * The only cleanup target is `~/.airlock/codex` in the remote home, and the path is not taken from the request. If an old exec-server whose owner is alive exists,
 * another window or machine is using old Airlock, so nothing is deleted. Ownerless exec-servers are stopped and then deleted.
 * On Linux, exec-server is found through /proc and its executable path is checked. Other OSes only look at pid files, and since this cannot be verified, an alive process counts as in use.
 */

import { lstat, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';
import { logger } from 'airgap-agent-common/logger';

import { listProcesses, readProcess } from '../core/process/adapter';
import type { ProcessEntry } from '../core/process/model';
import { isRunningState, parsePid } from '../core/process/service';
import { classifyServer, deleteFailureReason, isLegacyExecServer, legacyAirlockDir, legacyCodexDir, legacyRunDir, ownerPidOf } from './service';
import type { ServerState } from './service';

const LINUX_PLATFORM = 'linux';
const TEXT_ENCODING = 'utf8';
/** Only checks whether the process exists, without sending a signal. */
const PROBE_SIGNAL = 0;
const NO_PERMISSION = 'EPERM';
/** Wait time after asking a process to stop, and the check interval. If it does not end within this time, it is ended forcibly. */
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

/** Whether the process is running. A process that has ended but is not reaped is not running. */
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
    const entry = await readProcess(pid);
    return entry ? isRunningState(entry.state) : false;
}

/** Reads the owner (extension host) pid of each exec-server pid from the pid files. */
async function serverOwners(runDir: string): Promise<Map<number, number>> {
    const owners = new Map<number, number>();
    const names = await readdir(runDir).catch(() => [] as string[]);
    for (const name of names) {
        const owner = ownerPidOf(name);
        const server = owner === undefined ? undefined : parsePid(await readText(path.join(runDir, name)));
        if (owner !== undefined && server !== undefined) {
            owners.set(server, owner);
        }
    }
    return owners;
}

/** Finds running old exec-servers. */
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
    const table = await listProcesses().catch(() => [] as ProcessEntry[]);
    for (const entry of table) {
        if (entry.pid === process.pid || !isLegacyExecServer(entry.args, codexDir) || !isRunningState(entry.state)) {
            continue;
        }
        const owner = owners.get(entry.pid);
        servers.push({ pid: entry.pid, state: classifyServer(owner, owner !== undefined && (await isRunning(owner)), entry.parentPid) });
    }
    return servers;
}

/** Total size of files in a directory. Symbolic links are not followed. */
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

/** Stops a process. If it does not end after waiting, it is ended forcibly. True if it ended. */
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
        // It ended in the meantime.
    }
    await delay(STOP_POLL_MS);
    return !(await isRunning(pid));
}

/** Reports the old Codex directory and the state of old exec-servers. */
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

/** Stops ownerless old exec-servers and deletes the old Codex directory. Does nothing if an exec-server is in use. */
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
        const code = (err as NodeJS.ErrnoException | null)?.code;
        return { removed: false, stopped, reason: deleteFailureReason(dir, typeof code === 'string' ? code : undefined, err instanceof Error ? err.message : String(err)) };
    }
    // Nothing is deleted if other things remain in `~/.airlock`.
    await rmdir(legacyAirlockDir(home)).catch(() => undefined);
    log.info(`deleted ${dir}`);
    return { removed: true, stopped };
}
