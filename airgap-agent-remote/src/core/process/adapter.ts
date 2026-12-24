/**
 * Reads the process list of the remote host. Linux uses /proc, other OSes use ps.
 */

import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { ProcessEntry } from './model';
import { parseCommandLine, parseProcStat, parsePsLine } from './service';

const PROC_DIR = '/proc';
const STAT_FILE = 'stat';
const CMDLINE_FILE = 'cmdline';
const LINUX_PLATFORM = 'linux';
const PS_COMMAND = 'ps';
const PS_ARGS = ['-A', '-o', 'pid=,ppid=,pgid=,stat=,args='];
const PS_TIMEOUT_MS = 5000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
const run = promisify(execFile);

/** Reads one process from Linux /proc. Returns undefined on other OSes, if it exited in the meantime, or if it cannot be read. */
export async function readProcess(pid: number): Promise<ProcessEntry | undefined> {
    if (process.platform !== LINUX_PLATFORM) {
        return undefined;
    }
    try {
        const dir = path.join(PROC_DIR, String(pid));
        const stat = parseProcStat(await readFile(path.join(dir, STAT_FILE), 'latin1'));
        if (!stat) {
            return undefined;
        }
        const args = parseCommandLine(await readFile(path.join(dir, CMDLINE_FILE), 'utf8'));
        return { pid, ...stat, args };
    } catch {
        return undefined;
    }
}

/** Running process list. Throws if it cannot be read (for example, Windows without ps). */
export async function listProcesses(): Promise<ProcessEntry[]> {
    if (process.platform === LINUX_PLATFORM) {
        const names = await readdir(PROC_DIR);
        const pids = names.filter((name) => /^\d+$/.test(name)).map(Number);
        const entries = await Promise.all(pids.map((pid) => readProcess(pid)));
        return entries.filter((entry): entry is ProcessEntry => entry !== undefined);
    }
    const { stdout } = await run(PS_COMMAND, PS_ARGS, { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER });
    return stdout.split('\n').map((line) => parsePsLine(line)).filter((entry): entry is ProcessEntry => entry !== undefined);
}
