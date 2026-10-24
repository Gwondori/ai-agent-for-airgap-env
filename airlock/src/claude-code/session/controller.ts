/**
 * Claude Code 세션 파일 경계. shadow 안의 프로젝트 지침·프로젝트 설정·프로젝트 MCP 설정과,
 * shadow 옆의 wrapper 용 세션 메타데이터·MCP 설정을 기록하고 프록시 MCP 서버 접속 정보를 관리한다.
 */

import { randomBytes } from 'node:crypto';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import * as shadowAdapter from '../../shadow/adapter';
import type { AgentSession } from '../../shadow/controller';
import { shadowUriFor } from '../../shadow/controller';
import type { FolderRef, ShadowPlan } from '../../shadow/model';
import { planShadow } from '../../shadow/service';
import { buildHookSettings } from '../hook/service';
import * as mcpAdapter from '../mcp/adapter';
import type { ServerEndpoint } from '../mcp/model';
import { buildMcpConfig, SERVER_NAME, serverBaseUrl } from '../mcp/service';
import { buildProjectInstructions, buildProjectSettings, buildSessionMetadata, mcpConfigFileName, PROJECT_INSTRUCTIONS_FILE, PROJECT_MCP_CONFIG_FILE, PROJECT_SETTINGS_DIR, PROJECT_SETTINGS_FILE, sessionMarkerFileName, sessionMetadataFileName } from './service';

/** 공식 Claude Code 확장 ID. */
export const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';

const ENDPOINT_KEY_PREFIX = 'airlock.endpoint.';
const TOKEN_BYTES = 32;

/** MCP 설정 파일 URI. */
export function mcpConfigUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(shadowAdapter.shadowsRoot(context), mcpConfigFileName(plan.dirName));
}

/** wrapper 가 남기는 세션 표시 파일 URI. */
export function sessionMarkerUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(shadowAdapter.shadowsRoot(context), sessionMarkerFileName(plan.dirName));
}

/** wrapper 용 세션 메타데이터 URI. */
function sessionMetadataUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(shadowAdapter.shadowsRoot(context), sessionMetadataFileName(plan.dirName));
}

function newToken(): string {
    return randomBytes(TOKEN_BYTES).toString('hex');
}

/**
 * shadow 별 프록시 서버 접속 정보를 가져온다. 없으면 빈 포트와 새 토큰으로 만들어 저장한다.
 * 훅 토큰이 생기기 전에 저장된 정보에는 훅 토큰을 추가해 저장한다.
 */
export async function ensureEndpoint(context: vscode.ExtensionContext, plan: ShadowPlan): Promise<ServerEndpoint> {
    const stored = context.globalState.get<ServerEndpoint>(`${ENDPOINT_KEY_PREFIX}${plan.dirName}`);
    if (stored?.hookToken) {
        return stored;
    }
    const endpoint: ServerEndpoint = stored ? { ...stored, hookToken: newToken() } : { port: await mcpAdapter.findFreePort(), token: newToken(), hookToken: newToken() };
    await saveEndpoint(context, plan, endpoint);
    return endpoint;
}

/** shadow 별 프록시 서버 접속 정보를 저장한다. */
export async function saveEndpoint(context: vscode.ExtensionContext, plan: ShadowPlan, endpoint: ServerEndpoint): Promise<void> {
    await context.globalState.update(`${ENDPOINT_KEY_PREFIX}${plan.dirName}`, endpoint);
}

/**
 * shadow 의 프로젝트 설정(로컬 툴 거부 규칙, airlock HTTP 훅)을 내용이 다를 때만 기록한다. 기록했으면 true 를 반환한다.
 * 훅 주소에는 접속 정보의 포트가 들어가므로, 프록시 서버가 다른 포트로 시작하면 다시 기록해야 한다.
 */
export async function writeProjectSettings(context: vscode.ExtensionContext, plan: ShadowPlan, endpoint: ServerEndpoint): Promise<boolean> {
    const shadowUri = shadowUriFor(context, plan);
    const settingsDir = vscode.Uri.joinPath(shadowUri, PROJECT_SETTINGS_DIR);
    const hooks = endpoint.hookToken ? buildHookSettings(serverBaseUrl(endpoint.port), endpoint.hookToken) : undefined;
    await shadowAdapter.ensureDirectory(settingsDir);
    // wrapper 가 --mcp-config 로 같은 이름의 서버를 넘기면 CLI 는 그쪽을 쓰고 하나로 합친다 (CLI 2.1.301 확인).
    const mcpChanged = await shadowAdapter.writeJsonIfChanged(vscode.Uri.joinPath(shadowUri, PROJECT_MCP_CONFIG_FILE), buildMcpConfig(endpoint));
    const settingsChanged = await shadowAdapter.writeJsonIfChanged(vscode.Uri.joinPath(settingsDir, PROJECT_SETTINGS_FILE), buildProjectSettings(SERVER_NAME, hooks));
    return mcpChanged || settingsChanged;
}

/** shadow 안의 프로젝트 지침(CLAUDE.md)·프로젝트 설정과, shadow 옆의 MCP 설정·wrapper 용 세션 메타데이터를 기록한다. attach 할 때 호출된다. */
async function writeClaudeSessionFiles(context: vscode.ExtensionContext, remote: FolderRef): Promise<void> {
    const plan = planShadow(remote);
    const shadowUri = shadowUriFor(context, plan);
    const mcpConfigUri = mcpConfigUriFor(context, plan);
    const metadataUri = sessionMetadataUriFor(context, plan);
    const endpoint = await ensureEndpoint(context, plan);
    await shadowAdapter.writeText(vscode.Uri.joinPath(shadowUri, PROJECT_INSTRUCTIONS_FILE), buildProjectInstructions(plan));
    await writeProjectSettings(context, plan, endpoint);
    await shadowAdapter.writeJson(mcpConfigUri, buildMcpConfig(endpoint));
    await shadowAdapter.writeJson(metadataUri, buildSessionMetadata(plan, shadowUri.fsPath, [shadowAdapter.toUri(remote).fsPath], mcpConfigUri.fsPath));
    logger().info(`claude session files metadata=${metadataUri.fsPath}`);
}

/**
 * airlock 워크스페이스 창이 열릴 때 프로젝트 지침과 세션 메타데이터를 현재 airlock 정책으로 갱신한다.
 * 내용이 다를 때만 교체하므로 airlock 이 업데이트된 경우에만 실제로 기록된다.
 * 프록시 서버를 시작하기 전에 호출해야 한다. wrapper 는 서버가 준비된 뒤 메타데이터를 다시 읽는다.
 */
export async function refreshClaudeSessionFiles(context: vscode.ExtensionContext, remote: FolderRef, endpoint: ServerEndpoint): Promise<void> {
    const plan = planShadow(remote);
    const shadowUri = shadowUriFor(context, plan);
    await shadowAdapter.ensureDirectory(shadowUri);
    const instructionsChanged = await shadowAdapter.writeTextIfChanged(vscode.Uri.joinPath(shadowUri, PROJECT_INSTRUCTIONS_FILE), buildProjectInstructions(plan));
    const settingsChanged = await writeProjectSettings(context, plan, endpoint);
    const metadataChanged = await shadowAdapter.writeJsonIfChanged(sessionMetadataUriFor(context, plan), buildSessionMetadata(plan, shadowUri.fsPath, [shadowAdapter.toUri(remote).fsPath], mcpConfigUriFor(context, plan).fsPath));
    if (instructionsChanged || settingsChanged || metadataChanged) {
        logger().info(`session files refreshed instructions=${instructionsChanged} settings=${settingsChanged} metadata=${metadataChanged}`);
    }
}

/** 공용 attach 에 넘기는 Claude Code 세션 준비. */
export const claudeCodeSession: AgentSession = {
    extensionId: CLAUDE_EXTENSION_ID,
    writeSessionFiles: writeClaudeSessionFiles,
};
