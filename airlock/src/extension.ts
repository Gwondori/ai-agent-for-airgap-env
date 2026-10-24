/**
 * Airlock 확장 진입점. 명령을 등록하고, 창 종류에 따라 에이전트별 창 준비 또는 자동 attach 를 수행한다.
 * 에이전트(Claude Code, Codex)별 처리는 각 에이전트 폴더에 두고, 여기서는 순서만 정한다.
 */

import { initLogger, logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { logClaudeCodeKind, selfCheckCommand, startClaudeCodeWindow } from './claude-code/controller';
import { claudeCodeSession } from './claude-code/session/controller';
import { ensureClaudeCodeSetup } from './claude-code/setup/controller';
import { prepareCodexWindow, startCodexWindow } from './codex/controller';
import { codexSession } from './codex/session/controller';
import { ensureCodexSetup } from './codex/setup/controller';
import { ensureRemoteExtension } from './setup/controller';
import type { AgentSession } from './shadow/controller';
import { attach, autoAttach, detach, isAirlockWorkspace, migrateWorkspaceFiles } from './shadow/controller';

const ATTACH_COMMAND = 'airlock.attach';
const DETACH_COMMAND = 'airlock.detach';
const SELF_CHECK_COMMAND = 'airlock.selfCheck';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const RELOAD_ACTION = 'Reload Window';

/**
 * airlock 워크스페이스에서 로컬로 실행할 에이전트. attach 할 때 각자 세션 파일을 기록한다.
 * 공식 확장이 설치되지 않은 에이전트도 둔다. 워크스페이스 설정과 세션 파일은 그 확장이 없으면 쓰이지 않는다.
 */
const AGENTS: readonly AgentSession[] = [claudeCodeSession, codexSession];

/** 진행 중인 Codex 설정. 확장 목록이 연달아 바뀌어도 한 번에 하나만 실행한다. */
let codexSetup: Promise<void> | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logWorkspace();
    logClaudeCodeKind();
    context.subscriptions.push(
        vscode.commands.registerCommand(ATTACH_COMMAND, () => attach(context, AGENTS)),
        vscode.commands.registerCommand(DETACH_COMMAND, () => detach(context)),
        vscode.commands.registerCommand(SELF_CHECK_COMMAND, () => selfCheckCommand(context)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => logWorkspace()),
        vscode.extensions.onDidChange(() => {
            logClaudeCodeKind();
            setupCodex(context);
        }),
    );
    // 로컬 창에서 wrapper 배치와 공식 확장 설정을 맞춘다. 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 기다리지 않는다.
    // 두 에이전트의 알림이 겹치지 않도록 차례로 실행한다.
    ensureClaudeCodeSetup(context)
        .catch((err) => logger().error(`setup failed: ${err}`))
        .then(() => setupCodex(context));
    migrate(context).catch((err) => logger().error(`workspace migration failed: ${err}`));
    if (isAirlockWorkspace(context)) {
        // Codex 세션 메타데이터를 가장 먼저 준비 중으로 둔다. 없으면 Codex 가 shadow 에서 로컬로 명령을 실행한다.
        const codexRemote = await prepareCodexWindow(context).catch((err) => {
            logger().error(`codex session preparation failed: ${err}`);
            return undefined;
        });
        await startClaudeCodeWindow(context);
        // 원격 설치와 Codex 준비는 파일 전송이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
        // Codex 준비는 원격 airlock-remote 가 설치·업데이트된 뒤에 한다.
        ensureRemoteExtension(context)
            .catch((err) => logger().error(`remote setup failed: ${err}`))
            .then(() => (codexRemote ? startCodexWindow(context, codexRemote) : undefined));
        return;
    }
    // 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 결과를 기다리지 않는다.
    autoAttach(context, AGENTS).catch((err) => logger().error(`auto attach failed: ${err}`));
}

/** Codex wrapper 배치와 chatgpt.cliExecutable 설정을 실행한다. 이미 실행 중이면 그 결과를 기다리지 않고 넘어간다. */
function setupCodex(context: vscode.ExtensionContext): void {
    if (codexSetup) {
        return;
    }
    codexSetup = ensureCodexSetup(context)
        .catch((err) => logger().error(`codex setup failed: ${err}`))
        .finally(() => {
            codexSetup = undefined;
        });
}

/**
 * 이전 버전이 만든 워크스페이스 파일에 새 에이전트(Codex)의 로컬 실행 설정을 더한다.
 * 현재 창의 파일이 바뀌었으면 실행 위치 설정이 적용되도록 창 다시 열기를 안내한다. 한 번 고치면 다시 안내하지 않는다.
 */
async function migrate(context: vscode.ExtensionContext): Promise<void> {
    if (!(await migrateWorkspaceFiles(context, AGENTS))) {
        return;
    }
    const choice = await vscode.window.showInformationMessage('Airlock: this window can now also run Codex locally. Reload the window to apply.', RELOAD_ACTION);
    if (choice === RELOAD_ACTION) {
        await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
    }
}

/** 창 종류와 워크스페이스 폴더 목록을 기록한다. */
function logWorkspace(): void {
    const log = logger();
    log.info(`remoteName=${vscode.env.remoteName ?? '<local>'} workspaceFile=${vscode.workspace.workspaceFile?.toString() ?? '<none>'}`);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        log.info(`folder[${folder.index}] name=${folder.name} uri=${folder.uri.toString()}`);
    }
}
