/**
 * OS 프로세스 실행 어댑터. 이 확장 호스트가 실행 중인 원격 머신에서 셸 명령과 ripgrep 을 실행한다.
 *
 * 자식은 새 프로세스 그룹으로 실행하여, 시간 제한을 넘기면 셸이 만든 하위 프로세스까지 함께 종료한다.
 * 원격은 POSIX(Linux) 를 전제로 한다.
 */

import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';

import type { ExecRequest, ExecResult, RipgrepRequest } from 'airlock-common/claude-code/exec';

import { OutputBuffer, ripgrepCandidates, shellInvocation } from './service';

/** SIGTERM 후 SIGKILL 을 보내기까지 기다리는 시간. */
const KILL_GRACE_MS = 2000;

/** 프로세스 실행 제한. */
interface ProcessLimits {
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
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

/** 프로세스를 실행하고 결과를 반환한다. 실행 실패도 예외 대신 결과의 error 로 반환한다. */
function runProcess(file: string, args: readonly string[], limits: ProcessLimits): Promise<ExecResult> {
    return new Promise((resolve) => {
        const stdout = new OutputBuffer(limits.maxOutputBytes);
        const stderr = new OutputBuffer(limits.maxOutputBytes);
        let timedOut = false;
        let settled = false;

        const child = spawn(file, args, { cwd: limits.cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
            timedOut = true;
            killGroup(child.pid, 'SIGTERM');
            setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
        }, limits.timeoutMs);

        const settle = (exitCode: number | null, signal: string | null, error?: string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve({ stdout: stdout.text(), stderr: stderr.text(), exitCode, signal, timedOut, truncated: stdout.truncated || stderr.truncated, error });
        };

        child.stdout.on('data', (chunk: Buffer) => stdout.append(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
        child.on('error', (err) => settle(null, null, err.message));
        child.on('close', (code, signal) => settle(code, signal));
    });
}

/** 셸 명령을 실행하고 결과를 반환한다. */
export function runCommand(request: ExecRequest): Promise<ExecResult> {
    const shell = shellInvocation(request.command, process.env.SHELL);
    return runProcess(shell.file, shell.args, request);
}

/** ripgrep 을 셸 없이 실행하고 결과를 반환한다. */
export function runRipgrep(rgPath: string, request: RipgrepRequest): Promise<ExecResult> {
    return runProcess(rgPath, request.args, request);
}

function isExecutable(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** 원격 VS Code Server 에 포함된 rg 실행 파일을 찾는다. 없으면 undefined 를 반환한다. */
export function findRipgrep(appRoot: string): string | undefined {
    return ripgrepCandidates(appRoot, process.platform, process.arch).find(isExecutable);
}
