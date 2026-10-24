/**
 * 원격 Codex OS 어댑터. 번들 압축 해제, exec-server 실행·종료, 이전 확장 호스트가 남긴 exec-server 정리를 담당한다.
 *
 * 원격은 POSIX 를 전제로 한다. 압축 해제는 원격의 tar 를 쓴다.
 * exec-server 는 새 프로세스 그룹으로 실행하여, 종료할 때 그 아래 셸과 명령까지 함께 끝낸다.
 * 확장 호스트가 비정상 종료되면 dispose 가 불리지 않고 exec-server 가 남는다(ssh 연결이 끊겨도 남는 것을 관측).
 * 그래서 pid 파일을 남기고, 다음 시작 때 주인 확장 호스트가 없는 exec-server 를 정리한다.
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, unlinkSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';

import type { CodexPaths } from './service';
import { isExecServerCommandLine, ownerPidOf, parseListenPort } from './service';

const execFileAsync = promisify(execFile);

const TAR_COMMAND = 'tar';
const PS_COMMAND = 'ps';
const STAGING_SUFFIX = '.staging';
const PROC_DIR = '/proc';
const CMDLINE_FILE = 'cmdline';
const TEXT_ENCODING = 'utf8';
const LINE_BREAK = /\r?\n/;
/** SIGTERM 후 SIGKILL 을 보내기까지 기다리는 시간. */
const KILL_GRACE_MS = 2000;
/** 실행 중이지만 신호를 보낼 권한이 없는 프로세스의 오류 코드. */
const PERMISSION_DENIED = 'EPERM';

/** 실행 중인 exec-server. */
export interface RunningExecServer {
    child: ChildProcess;
    port: number;
}

/** 실행 파일인지 확인한다. */
export function isExecutable(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** 파일이 있는지 확인한다. */
export async function fileExists(path: string): Promise<boolean> {
    try {
        return (await stat(path)).isFile();
    } catch {
        return false;
    }
}

/**
 * 올린 압축 파일을 번들 디렉터리에 설치한다. 실패하면 예외를 던진다.
 * 같은 디렉터리의 임시 위치에 풀고 실행 파일을 확인한 뒤 이름을 바꿔 넣으므로, 실패해도 반쯤 풀린 설치가 남지 않는다.
 * 압축 파일의 최상위 디렉터리는 binDir 이다. 성공하든 실패하든 압축 파일과 임시 위치는 지운다.
 */
export async function installArchive(paths: CodexPaths, binDir: string): Promise<void> {
    const staging = `${paths.installDir}${STAGING_SUFFIX}-${process.pid}`;
    try {
        await rm(staging, { recursive: true, force: true });
        await mkdir(staging, { recursive: true });
        await execFileAsync(TAR_COMMAND, ['-xzf', paths.uploadPath, '-C', staging]);
        const extracted = posix.join(staging, binDir);
        if (!isExecutable(posix.join(extracted, posix.basename(paths.executable)))) {
            throw new Error(`archive does not contain ${binDir}/${posix.basename(paths.executable)}`);
        }
        await rm(paths.installDir, { recursive: true, force: true });
        await rename(extracted, paths.installDir);
    } finally {
        await rm(staging, { recursive: true, force: true });
        await rm(paths.uploadPath, { force: true });
    }
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
    if (pid === undefined) {
        return;
    }
    try {
        process.kill(-pid, signal);
    } catch {
        // 이미 종료된 프로세스 그룹이면 무시한다.
    }
}

/** exec-server 프로세스 그룹을 종료한다. SIGTERM 으로 끝나지 않으면 잠시 뒤 SIGKILL 을 보낸다. */
export function stopProcessGroup(pid: number | undefined): void {
    killGroup(pid, 'SIGTERM');
    setTimeout(() => killGroup(pid, 'SIGKILL'), KILL_GRACE_MS).unref();
}

/**
 * exec-server 를 실행하고 stdout 에 실제 포트가 나올 때까지 기다린다.
 * 포트가 나오기 전에 종료되거나 제한 시간을 넘기면 예외를 던진다. stderr 는 줄 단위로 onStderr 에 넘긴다.
 */
export function startExecServer(executable: string, args: readonly string[], cwd: string, timeoutMs: number, onStderr: (line: string) => void): Promise<RunningExecServer> {
    return new Promise((resolve, reject) => {
        const child = spawn(executable, args, { cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderrTail = '';
        let settled = false;
        const fail = (message: string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            stopProcessGroup(child.pid);
            reject(new Error(stderrTail.trim() === '' ? message : `${message}: ${stderrTail.trim()}`));
        };
        const timer = setTimeout(() => fail(`exec-server did not report its port within ${timeoutMs}ms`), timeoutMs);
        child.stdout.setEncoding(TEXT_ENCODING);
        child.stderr.setEncoding(TEXT_ENCODING);
        child.stdout.on('data', (chunk: string) => {
            if (settled) {
                return;
            }
            stdout += chunk;
            const port = parseListenPort(stdout);
            if (port !== undefined) {
                settled = true;
                clearTimeout(timer);
                resolve({ child, port });
            }
        });
        child.stderr.on('data', (chunk: string) => {
            stderrTail = `${stderrTail}${chunk}`.slice(-1000);
            chunk.split(LINE_BREAK).filter((line) => line.trim() !== '').forEach(onStderr);
        });
        child.on('error', (err) => fail(`exec-server could not start: ${err.message}`));
        child.on('exit', (code, signal) => fail(`exec-server exited before listening (code=${code} signal=${signal})`));
    });
}

/** 프로세스가 살아 있는지 확인한다. 권한이 없어 신호를 못 보내는 경우도 살아 있는 것으로 본다. */
export function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === PERMISSION_DENIED;
    }
}

/** 프로세스 명령행을 읽는다. Linux 는 /proc, 그 외는 ps 를 쓴다. 읽지 못하면 undefined. */
async function commandLineOf(pid: number): Promise<string | undefined> {
    try {
        return await readFile(posix.join(PROC_DIR, String(pid), CMDLINE_FILE), TEXT_ENCODING);
    } catch {
        try {
            return (await execFileAsync(PS_COMMAND, ['-o', 'command=', '-p', String(pid)])).stdout;
        } catch {
            return undefined;
        }
    }
}

/** pid 파일을 기록한다. */
export async function writePidFile(dir: string, fileName: string, pid: number): Promise<void> {
    await mkdir(dir, { recursive: true });
    await writeFile(posix.join(dir, fileName), `${pid}\n`, TEXT_ENCODING);
}

/** pid 파일을 지운다. dispose 에서 부르므로 동기로 처리하고 실패는 무시한다. */
export function removePidFileSync(dir: string, fileName: string): void {
    try {
        unlinkSync(posix.join(dir, fileName));
    } catch {
        // 이미 없으면 무시한다.
    }
}

/**
 * 주인 확장 호스트가 없는 exec-server 를 종료하고 그 pid 파일을 지운다. 종료한 개수를 반환한다.
 * 다른 창의 확장 호스트가 살아 있으면 그 exec-server 는 건드리지 않는다. pid 가 다른 프로세스에 재사용됐을 수 있으므로
 * 명령행이 exec-server 일 때만 종료한다.
 */
export async function cleanStaleExecServers(dir: string): Promise<number> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return 0;
    }
    let stopped = 0;
    for (const name of names) {
        const owner = ownerPidOf(name);
        if (owner === undefined || owner === process.pid || isAlive(owner)) {
            continue;
        }
        const pid = Number((await readFile(posix.join(dir, name), TEXT_ENCODING).catch(() => '')).trim());
        if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
            const commandLine = await commandLineOf(pid);
            if (commandLine !== undefined && isExecServerCommandLine(commandLine)) {
                stopProcessGroup(pid);
                stopped++;
            }
        }
        await rm(posix.join(dir, name), { force: true });
    }
    return stopped;
}
