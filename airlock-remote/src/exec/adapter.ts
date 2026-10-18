/**
 * OS 프로세스 실행 어댑터. 이 확장 호스트가 실행 중인 원격 머신에서 셸 명령을 실행한다.
 *
 * 자식은 새 프로세스 그룹으로 실행하여, 시간 제한을 넘기면 셸이 만든 하위 프로세스까지 함께 종료한다.
 * 원격은 POSIX(Linux) 를 전제로 한다.
 */

import { spawn } from 'node:child_process';

import type { ExecRequest, ExecResult } from 'airlock-common/exec';

import { OutputBuffer, shellInvocation } from './service';

/** SIGTERM 후 SIGKILL 을 보내기까지 기다리는 시간. */
const KILL_GRACE_MS = 2000;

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

/** 명령을 실행하고 결과를 반환한다. 실행 실패도 예외 대신 결과의 error 로 반환한다. */
export function runCommand(request: ExecRequest): Promise<ExecResult> {
    return new Promise((resolve) => {
        const shell = shellInvocation(request.command, process.env.SHELL);
        const stdout = new OutputBuffer(request.maxOutputBytes);
        const stderr = new OutputBuffer(request.maxOutputBytes);
        let timedOut = false;
        let settled = false;

        const child = spawn(shell.file, shell.args, { cwd: request.cwd, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const timer = setTimeout(() => {
            timedOut = true;
            killGroup(child.pid, 'SIGTERM');
            setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
        }, request.timeoutMs);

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
