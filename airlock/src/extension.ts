/**
 * Airlock 확장 진입점. 명령을 등록하고, 창 종류에 따라 에이전트별 창 준비 또는 자동 attach 를 수행한다.
 * 에이전트(Claude Code, Codex)별 처리는 각 에이전트 폴더에 두고, 여기서는 순서만 정한다.
 */

import { initLogger, logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { logClaudeCodeKind, selfCheckCommand, startClaudeCodeWindow } from './claude-code/controller';
import { claudeCodeSession } from './claude-code/session/controller';
import { ensureClaudeCodeSetup } from './claude-code/setup/controller';
import { ensureRemoteExtension } from './setup/controller';
import type { AgentSession } from './shadow/controller';
import { attach, autoAttach, detach, isAirlockWorkspace } from './shadow/controller';

const ATTACH_COMMAND = 'airlock.attach';
const DETACH_COMMAND = 'airlock.detach';
const SELF_CHECK_COMMAND = 'airlock.selfCheck';

/** airlock 워크스페이스에서 로컬로 실행할 에이전트. attach 할 때 각자 세션 파일을 기록한다. */
const AGENTS: readonly AgentSession[] = [claudeCodeSession];

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logWorkspace();
    logClaudeCodeKind();
    context.subscriptions.push(
        vscode.commands.registerCommand(ATTACH_COMMAND, () => attach(context, AGENTS)),
        vscode.commands.registerCommand(DETACH_COMMAND, () => detach(context)),
        vscode.commands.registerCommand(SELF_CHECK_COMMAND, () => selfCheckCommand(context)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => logWorkspace()),
        vscode.extensions.onDidChange(() => logClaudeCodeKind()),
    );
    // 로컬 창에서 wrapper 배치와 공식 확장 설정을 맞춘다. 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 기다리지 않는다.
    ensureClaudeCodeSetup(context).catch((err) => logger().error(`setup failed: ${err}`));
    if (isAirlockWorkspace(context)) {
        await startClaudeCodeWindow(context);
        // 원격 설치는 파일 전송이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
        ensureRemoteExtension(context).catch((err) => logger().error(`remote setup failed: ${err}`));
        return;
    }
    // 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 결과를 기다리지 않는다.
    autoAttach(context, AGENTS).catch((err) => logger().error(`auto attach failed: ${err}`));
}

/** 창 종류와 워크스페이스 폴더 목록을 기록한다. */
function logWorkspace(): void {
    const log = logger();
    log.info(`remoteName=${vscode.env.remoteName ?? '<local>'} workspaceFile=${vscode.workspace.workspaceFile?.toString() ?? '<none>'}`);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        log.info(`folder[${folder.index}] name=${folder.name} uri=${folder.uri.toString()}`);
    }
}
