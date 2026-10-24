/**
 * Claude Code 창 경계. airlock 워크스페이스 창에서 세션 파일을 갱신하고 프록시 MCP 서버·훅·링크 처리와 자가 점검을 시작한다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import * as shadowAdapter from '../shadow/adapter';
import { shadowUriFor } from '../shadow/controller';
import { findRemoteRoot, planShadow } from '../shadow/service';
import { HookHandler } from './hook/controller';
import { LinkPlaceholders } from './link/controller';
import { startProxyServer } from './mcp/controller';
import type { RemoteContext } from './mcp/model';
import { buildMcpConfig } from './mcp/service';
import { runSelfCheck, watchWrapperSetting } from './selfcheck/controller';
import type { SelfCheckTarget } from './selfcheck/controller';
import { CLAUDE_EXTENSION_ID, ensureEndpoint, mcpConfigUriFor, refreshClaudeSessionFiles, saveEndpoint, sessionMarkerUriFor, writeProjectSettings } from './session/controller';

const WINDOWS_PLATFORM = 'win32';

/** 이 창의 자가 점검 대상. airlock 워크스페이스 창에서 프록시 서버가 시작된 뒤에만 정해진다. */
let selfCheckTarget: SelfCheckTarget | undefined;

/** 공식 확장의 실행 위치와 remote.extensionKind 설정을 기록한다. 원격 확장 호스트에서 실행 중이면 찾을 수 없다. */
export function logClaudeCodeKind(): void {
    const claude = vscode.extensions.getExtension(CLAUDE_EXTENSION_ID);
    logger().info(`${CLAUDE_EXTENSION_ID} extensionKind=${claude ? vscode.ExtensionKind[claude.extensionKind] : '<not found>'} remote.extensionKind ${shadowAdapter.describeExtensionKindSetting()}`);
}

/**
 * airlock 워크스페이스 창에서 세션 파일을 현재 정책으로 갱신한 뒤 프록시 MCP 서버를 시작한다.
 * 이 순서 때문에 서버가 떠 있으면 메타데이터도 최신이다. wrapper 는 서버 준비를 기다린 뒤 메타데이터를 다시 읽는다.
 * MCP 설정 파일은 내용이 다를 때만 다시 기록한다. 창이 뜨는 동안 CLI 가 같은 파일을 읽을 수 있기 때문이다.
 */
async function serveProxy(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const remote = findRemoteRoot(shadowAdapter.currentFolders());
    if (!remote) {
        log.warn('airlock workspace without a remote folder; proxy server not started');
        return;
    }
    const plan = planShadow(remote);
    const preferred = await ensureEndpoint(context, plan);
    await refreshClaudeSessionFiles(context, remote, preferred);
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
    if (await shadowAdapter.writeJsonIfChanged(mcpConfigUriFor(context, plan), buildMcpConfig(server.endpoint))) {
        log.info(`mcp config written for port ${server.endpoint.port}`);
    }
    selfCheckTarget = { plan, shadowPath: remoteContext.shadowPath, markerUri: sessionMarkerUriFor(context, plan), claudeExtensionId: CLAUDE_EXTENSION_ID };
}

/**
 * airlock 워크스페이스 창에서 Claude Code 쪽을 시작한다. wrapper 설정 감시, 프록시 서버 시작 후 자가 점검을 실행한다.
 * 점검은 CLI 실행이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
 */
export async function startClaudeCodeWindow(context: vscode.ExtensionContext): Promise<void> {
    context.subscriptions.push(watchWrapperSetting());
    await serveProxy(context);
    if (selfCheckTarget) {
        runSelfCheck(context, selfCheckTarget, false).catch((err) => logger().error(`self-check failed: ${err}`));
    }
}

/** 자가 점검 명령. airlock 워크스페이스 창에서만 실행하며, 변경 여부와 무관하게 점검한다. */
export async function selfCheckCommand(context: vscode.ExtensionContext): Promise<void> {
    if (!selfCheckTarget) {
        vscode.window.showWarningMessage('Airlock: self-check is only available in a window attached by Airlock.');
        return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Airlock: running self-check...' }, () => runSelfCheck(context, selfCheckTarget as SelfCheckTarget, true));
}
