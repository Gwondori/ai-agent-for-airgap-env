/**
 * Airlock Remote 확장 진입점. 원격 확장 호스트에서 실행되며 airlock 의 명령 실행 요청을 처리한다.
 */

import { EXEC_COMMAND, failedExecResult } from 'airlock-common/exec';
import type { ExecResult } from 'airlock-common/exec';
import { initLogger, logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { runCommand } from './exec/adapter';
import { validateRequest } from './exec/service';

/** 로그에 남길 명령 문자열의 최대 길이. */
const LOGGED_COMMAND_LENGTH = 200;

export function activate(context: vscode.ExtensionContext): void {
    initLogger(context);
    logger().info(`airlock-remote active platform=${process.platform} shell=${process.env.SHELL ?? '<unset>'}`);
    context.subscriptions.push(vscode.commands.registerCommand(EXEC_COMMAND, (raw: unknown) => exec(raw)));
}

/** 요청을 검증하고 명령을 실행한다. */
async function exec(raw: unknown): Promise<ExecResult> {
    const log = logger();
    const request = validateRequest(raw);
    if (typeof request === 'string') {
        log.warn(`exec rejected: ${request}`);
        return failedExecResult(request);
    }
    const started = Date.now();
    const result = await runCommand(request);
    log.info(`exec cwd=${request.cwd} command=${request.command.slice(0, LOGGED_COMMAND_LENGTH)} exit=${result.exitCode} signal=${result.signal} timedOut=${result.timedOut} truncated=${result.truncated} ms=${Date.now() - started}${result.error ? ` error=${result.error}` : ''}`);
    return result;
}
