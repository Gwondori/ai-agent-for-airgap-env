/**
 * Airlock Remote 확장 진입점. 원격 확장 호스트에서 실행되며 airlock 의 상태 확인 요청과,
 * Claude Code 용 명령·ripgrep 실행 요청, Codex 용 번들 설치·exec-server 시작 요청을 처리한다.
 */

import * as os from 'node:os';

import { EXEC_COMMAND, EXEC_PROTOCOL_VERSION, failedExecResult, RIPGREP_COMMAND } from 'airlock-common/claude-code/exec';
import type { ExecResult } from 'airlock-common/claude-code/exec';
import { CODEX_INSTALL_COMMAND, CODEX_PROTOCOL_VERSION, CODEX_START_COMMAND, CODEX_STATUS_COMMAND } from 'airlock-common/codex';
import { initLogger, logger } from 'airlock-common/logger';
import { PING_COMMAND } from 'airlock-common/remote';
import type { RemotePing } from 'airlock-common/remote';
import * as vscode from 'vscode';

import { findRipgrep, runCommand, runRipgrep } from './claude-code/exec/adapter';
import { validateRequest, validateRipgrepRequest } from './claude-code/exec/service';
import { CodexRemote } from './codex/controller';

/** 로그에 남길 명령 문자열의 최대 길이. */
const LOGGED_COMMAND_LENGTH = 200;

export function activate(context: vscode.ExtensionContext): void {
    initLogger(context);
    const rgPath = findRipgrep(vscode.env.appRoot);
    logger().info(`airlock-remote active platform=${process.platform} shell=${process.env.SHELL ?? '<unset>'} rg=${rgPath ?? '<not found>'}`);
    const ping: RemotePing = { version: context.extension.packageJSON.version, protocolVersion: EXEC_PROTOCOL_VERSION, codexProtocolVersion: CODEX_PROTOCOL_VERSION };
    // 확장 호스트가 끝나면 subscriptions 를 정리하면서 exec-server 도 종료한다.
    const codex = new CodexRemote(os.homedir());
    context.subscriptions.push(
        codex,
        vscode.commands.registerCommand(PING_COMMAND, () => ping),
        vscode.commands.registerCommand(EXEC_COMMAND, (raw: unknown) => exec(raw)),
        vscode.commands.registerCommand(RIPGREP_COMMAND, (raw: unknown) => ripgrep(rgPath, raw)),
        vscode.commands.registerCommand(CODEX_STATUS_COMMAND, (raw: unknown) => codex.status(raw)),
        vscode.commands.registerCommand(CODEX_INSTALL_COMMAND, (raw: unknown) => codex.install(raw)),
        vscode.commands.registerCommand(CODEX_START_COMMAND, (raw: unknown) => codex.start(raw)),
    );
}

function describeResult(result: ExecResult): string {
    return `exit=${result.exitCode} signal=${result.signal} timedOut=${result.timedOut} truncated=${result.truncated}${result.error ? ` error=${result.error}` : ''}`;
}

/** 요청을 검증하고 셸 명령을 실행한다. */
async function exec(raw: unknown): Promise<ExecResult> {
    const log = logger();
    const request = validateRequest(raw);
    if (typeof request === 'string') {
        log.warn(`exec rejected: ${request}`);
        return failedExecResult(request);
    }
    const started = Date.now();
    const result = await runCommand(request);
    log.info(`exec cwd=${request.cwd} command=${request.command.slice(0, LOGGED_COMMAND_LENGTH)} ${describeResult(result)} ms=${Date.now() - started}`);
    return result;
}

/** 요청을 검증하고 ripgrep 을 실행한다. */
async function ripgrep(rgPath: string | undefined, raw: unknown): Promise<ExecResult> {
    const log = logger();
    if (rgPath === undefined) {
        return failedExecResult(`ripgrep was not found in the VS Code Server installation (${vscode.env.appRoot})`);
    }
    const request = validateRipgrepRequest(raw);
    if (typeof request === 'string') {
        log.warn(`ripgrep rejected: ${request}`);
        return failedExecResult(request);
    }
    const started = Date.now();
    const result = await runRipgrep(rgPath, request);
    log.info(`ripgrep cwd=${request.cwd} args=${JSON.stringify(request.args).slice(0, LOGGED_COMMAND_LENGTH)} ${describeResult(result)} ms=${Date.now() - started}`);
    return result;
}
