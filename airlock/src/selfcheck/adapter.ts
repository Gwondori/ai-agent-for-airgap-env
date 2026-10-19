/**
 * 자가 점검의 OS/vscode 어댑터. 공식 확장 설정과 세션 표시 파일을 읽고, 오프라인 init 확인용 프로세스를 실행한다.
 */

import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';

import * as vscode from 'vscode';

import type { EnvironmentVariable, InitReport } from './model';
import { parseEnvironmentVariables, parseInitLine, probeInputLine } from './service';

const CLAUDE_SECTION = 'claudeCode';
const WRAPPER_KEY = 'claudeProcessWrapper';
const ENVIRONMENT_KEY = 'environmentVariables';
/** 공식 확장의 번들 CLI 위치 (v2.1.289 이후 관측). 세션 표시 파일이 없을 때만 쓴다. */
const BUNDLED_CLI_DIRS: readonly string[] = ['resources', 'native-binary'];
const CLI_NAME = 'claude';
const WINDOWS_PLATFORM = 'win32';
const WINDOWS_EXE_SUFFIX = '.exe';
const LINE_BREAK = /\r?\n/;
/** 실패 원인으로 보여줄 stderr 끝부분 길이. */
const STDERR_TAIL_CHARS = 500;

/** 공식 확장 설정의 wrapper 경로. 없으면 undefined. */
export function wrapperSetting(): string | undefined {
    const value = vscode.workspace.getConfiguration(CLAUDE_SECTION).get<string>(WRAPPER_KEY, '').trim();
    return value === '' ? undefined : value;
}

/** 공식 확장 설정의 환경변수 목록. */
export function environmentSetting(): EnvironmentVariable[] {
    return parseEnvironmentVariables(vscode.workspace.getConfiguration(CLAUDE_SECTION).get(ENVIRONMENT_KEY));
}

/** 공식 확장의 번들 CLI 경로. */
export function bundledCliPath(claudeExtensionPath: string): string {
    const name = process.platform === WINDOWS_PLATFORM ? `${CLI_NAME}${WINDOWS_EXE_SUFFIX}` : CLI_NAME;
    return path.join(claudeExtensionPath, ...BUNDLED_CLI_DIRS, name);
}

/** 파일 상태를 키로 쓸 문자열로 반환한다. 없으면 undefined. */
export async function fileFingerprint(file: string): Promise<string | undefined> {
    try {
        const info = await stat(file);
        return `${info.size}:${info.mtimeMs}`;
    } catch {
        return undefined;
    }
}

/** 세션 표시 파일에서 실제 세션이 사용한 CLI 경로를 읽는다. 없거나 해석할 수 없으면 undefined. */
export async function markerCliPath(markerUri: vscode.Uri): Promise<string | undefined> {
    try {
        const marker: unknown = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(markerUri)).toString('utf8'));
        const cliPath = (marker as { cliPath?: unknown }).cliPath;
        return typeof cliPath === 'string' && cliPath !== '' ? cliPath : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 프로세스를 stream-json 세션으로 실행하고 첫 system/init 을 받으면 종료시킨다.
 * init 을 받지 못하면 실패 이유 문자열을 반환한다. wrapper 는 종료되면 CLI 도 함께 종료한다.
 */
export function runInitProbe(file: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<InitReport | string> {
    return new Promise((resolve) => {
        let settled = false;
        let pending = '';
        let stderr = '';
        const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        const finish = (result: InitReport | string) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            child.kill();
            resolve(result);
        };
        const timer = setTimeout(() => finish(`no init message within ${timeoutMs}ms${stderr ? `: ${stderr.slice(-STDERR_TAIL_CHARS)}` : ''}`), timeoutMs);

        child.stdout.on('data', (chunk: Buffer) => {
            pending += chunk.toString('utf8');
            const lines = pending.split(LINE_BREAK);
            pending = lines.pop() ?? '';
            for (const line of lines) {
                const report = parseInitLine(line);
                if (report) {
                    finish(report);
                    return;
                }
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr = `${stderr}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_CHARS);
        });
        child.on('error', (err) => finish(`failed to start ${file}: ${err.message}`));
        child.on('close', (code) => finish(`${path.basename(file)} exited with code ${code} before init${stderr ? `: ${stderr.trim()}` : ''}`));
        child.stdin.on('error', () => {
            // 프로세스가 먼저 종료되면 쓰기 오류가 나므로 무시한다. 결과는 close 에서 처리한다.
        });
        child.stdin.write(probeInputLine());
    });
}
