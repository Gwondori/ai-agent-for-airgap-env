/**
 * Airlock 확장 진입점. 명령을 등록하고, 창 종류에 따라 프록시 MCP 서버 시작 또는 자동 attach 를 수행한다.
 */

import { initLogger, logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { HookHandler } from './claude-code/hook/controller';
import { LinkPlaceholders } from './claude-code/link/controller';
import { startProxyServer } from './claude-code/mcp/controller';
import type { RemoteContext } from './claude-code/mcp/model';
import { buildMcpConfig } from './claude-code/mcp/service';
import { runSelfCheck, watchWrapperSetting } from './claude-code/selfcheck/controller';
import type { SelfCheckTarget } from './claude-code/selfcheck/controller';
import { ensureLocalSetup, ensureRemoteExtension } from './setup/controller';
import * as adapter from './shadow/adapter';
import { attach, autoAttach, CLAUDE_EXTENSION_ID, detach, ensureEndpoint, isAirlockWorkspace, mcpConfigUriFor, refreshSessionFiles, saveEndpoint, sessionMarkerUriFor, shadowUriFor, writeProjectSettings } from './shadow/controller';
import { findRemoteRoot, planShadow } from './shadow/service';

const ATTACH_COMMAND = 'airlock.attach';
const DETACH_COMMAND = 'airlock.detach';
const SELF_CHECK_COMMAND = 'airlock.selfCheck';
const WINDOWS_PLATFORM = 'win32';

/** 이 창의 자가 점검 대상. airlock 워크스페이스 창에서 프록시 서버가 시작된 뒤에만 정해진다. */
let selfCheckTarget: SelfCheckTarget | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logWorkspace();
    logClaudeKind();
    context.subscriptions.push(
        vscode.commands.registerCommand(ATTACH_COMMAND, () => attach(context)),
        vscode.commands.registerCommand(DETACH_COMMAND, () => detach(context)),
        vscode.commands.registerCommand(SELF_CHECK_COMMAND, () => selfCheckCommand(context)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => logWorkspace()),
        vscode.extensions.onDidChange(() => logClaudeKind()),
    );
    // 로컬 창에서 wrapper 배치와 공식 확장 설정을 맞춘다. 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 기다리지 않는다.
    ensureLocalSetup(context).catch((err) => logger().error(`setup failed: ${err}`));
    if (isAirlockWorkspace(context)) {
        context.subscriptions.push(watchWrapperSetting());
        await serveProxy(context);
        // 원격 설치와 점검은 CLI 실행·파일 전송이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
        ensureRemoteExtension(context).catch((err) => logger().error(`remote setup failed: ${err}`));
        if (selfCheckTarget) {
            runSelfCheck(context, selfCheckTarget, false).catch((err) => logger().error(`self-check failed: ${err}`));
        }
        return;
    }
    // 알림 응답을 기다리는 동안 활성화가 끝나지 않도록 결과를 기다리지 않는다.
    autoAttach(context).catch((err) => logger().error(`auto attach failed: ${err}`));
}

/** 창 종류와 워크스페이스 폴더 목록을 기록한다. */
function logWorkspace(): void {
    const log = logger();
    log.info(`remoteName=${vscode.env.remoteName ?? '<local>'} workspaceFile=${vscode.workspace.workspaceFile?.toString() ?? '<none>'}`);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        log.info(`folder[${folder.index}] name=${folder.name} uri=${folder.uri.toString()}`);
    }
}

/** 공식 확장의 실행 위치와 remote.extensionKind 설정을 기록한다. 원격 확장 호스트에서 실행 중이면 찾을 수 없다. */
function logClaudeKind(): void {
    const log = logger();
    const claude = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
    log.info(`${CLAUDE_EXTENSION_ID} extensionKind=${claude ? vscode.ExtensionKind[claude.extensionKind] : '<not found>'} remote.extensionKind ${adapter.describeExtensionKindSetting()}`);
}

/**
 * airlock 워크스페이스 창에서 세션 파일을 현재 정책으로 갱신한 뒤 프록시 MCP 서버를 시작한다.
 * 이 순서 때문에 서버가 떠 있으면 메타데이터도 최신이다. wrapper 는 서버 준비를 기다린 뒤 메타데이터를 다시 읽는다.
 * MCP 설정 파일은 내용이 다를 때만 다시 기록한다. 창이 뜨는 동안 CLI 가 같은 파일을 읽을 수 있기 때문이다.
 */
async function serveProxy(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const remote = findRemoteRoot(adapter.currentFolders());
    if (!remote) {
        log.warn('airlock workspace without a remote folder; proxy server not started');
        return;
    }
    const plan = planShadow(remote);
    const preferred = await ensureEndpoint(context, plan);
    await refreshSessionFiles(context, remote, preferred);
    const remoteContext: RemoteContext = {
        remoteAuthority: plan.remoteAuthority,
        remoteRoot: plan.remotePath,
        shadowPath: shadowUriFor(context, plan).fsPath,
        windows: process.platform === WINDOWS_PLATFORM,
    };
    const links = new LinkPlaceholders(remoteContext, shadowUriFor(context, plan));
    const hooks = new HookHandler(remoteContext, links);
    // 대리 파일 기록과 훅 처리는 툴 응답을 늦추지 않도록 기다리지 않는다.
    const server = await startProxyServer(remoteContext, preferred, context.extension.packageJSON.version, {
        onRemoteFiles: (hints) => void links.record(hints),
        onHook: (path, payload) => hooks.handle(path, payload),
    });
    context.subscriptions.push(links, hooks, server);
    if (server.endpoint.port !== preferred.port) {
        await saveEndpoint(context, plan, server.endpoint);
        await writeProjectSettings(context, plan, server.endpoint);
    }
    if (await adapter.writeJsonIfChanged(mcpConfigUriFor(context, plan), buildMcpConfig(server.endpoint))) {
        log.info(`mcp config written for port ${server.endpoint.port}`);
    }
    selfCheckTarget = { plan, shadowPath: remoteContext.shadowPath, markerUri: sessionMarkerUriFor(context, plan), claudeExtensionId: CLAUDE_EXTENSION_ID };
}

/** 자가 점검 명령. airlock 워크스페이스 창에서만 실행하며, 변경 여부와 무관하게 점검한다. */
async function selfCheckCommand(context: vscode.ExtensionContext): Promise<void> {
    if (!selfCheckTarget) {
        vscode.window.showWarningMessage('Airlock: self-check is only available in a window attached by Airlock.');
        return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Airlock: running self-check...' }, () => runSelfCheck(context, selfCheckTarget as SelfCheckTarget, true));
}
