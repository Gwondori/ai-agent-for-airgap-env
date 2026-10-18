/**
 * Airlock 확장 진입점. 명령을 등록하고, 창 종류에 따라 프록시 MCP 서버 시작 또는 자동 attach 를 수행한다.
 */

import { initLogger, logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { startProxyServer } from './mcp/controller';
import type { RemoteContext } from './mcp/model';
import { buildMcpConfig } from './mcp/service';
import * as adapter from './shadow/adapter';
import { attach, autoAttach, CLAUDE_EXTENSION_ID, detach, ensureEndpoint, isAirlockWorkspace, mcpConfigUriFor, refreshSessionFiles, saveEndpoint, shadowUriFor } from './shadow/controller';
import { findRemoteRoot, planShadow } from './shadow/service';

const ATTACH_COMMAND = 'airlock.attach';
const DETACH_COMMAND = 'airlock.detach';
const WINDOWS_PLATFORM = 'win32';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logWorkspace();
    logClaudeKind();
    context.subscriptions.push(
        vscode.commands.registerCommand(ATTACH_COMMAND, () => attach(context)),
        vscode.commands.registerCommand(DETACH_COMMAND, () => detach(context)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => logWorkspace()),
        vscode.extensions.onDidChange(() => logClaudeKind()),
    );
    if (isAirlockWorkspace(context)) {
        await serveProxy(context);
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
    await refreshSessionFiles(context, remote);
    const plan = planShadow(remote);
    const remoteContext: RemoteContext = {
        remoteAuthority: plan.remoteAuthority,
        remoteRoot: plan.remotePath,
        shadowPath: shadowUriFor(context, plan).fsPath,
        windows: process.platform === WINDOWS_PLATFORM,
    };
    const preferred = await ensureEndpoint(context, plan);
    const server = await startProxyServer(remoteContext, preferred, context.extension.packageJSON.version);
    context.subscriptions.push(server);
    if (server.endpoint.port !== preferred.port) {
        await saveEndpoint(context, plan, server.endpoint);
    }
    if (await adapter.writeJsonIfChanged(mcpConfigUriFor(context, plan), buildMcpConfig(server.endpoint))) {
        log.info(`mcp config written for port ${server.endpoint.port}`);
    }
}
