/**
 * 원격 호스트의 프로세스 목록 읽기. Linux 는 /proc, 다른 OS 는 ps 를 쓴다.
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

/** Linux /proc 에서 프로세스 하나를 읽는다. 다른 OS 이거나, 그사이 끝났거나, 읽을 수 없으면 undefined. */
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

/** 실행 중인 프로세스 목록. 읽을 수 없으면 예외를 던진다(예: ps 가 없는 Windows). */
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
