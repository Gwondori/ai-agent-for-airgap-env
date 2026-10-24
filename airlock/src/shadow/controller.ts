/**
 * shadow 워크스페이스 전환 경계. attach/detach 명령과 자동 attach 를 처리한다.
 *
 * attach 는 shadow 폴더, 원격 폴더, 창 전용 설정을 담은 워크스페이스 파일과 세션 파일을 기록한 뒤 현재 창에서 연다.
 * detach 는 원격 폴더를 단일 폴더 창으로 다시 연다.
 */

import { randomBytes } from 'node:crypto';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { buildHookSettings } from '../claude-code/hook/service';
import * as mcpAdapter from '../claude-code/mcp/adapter';
import type { ServerEndpoint } from '../claude-code/mcp/model';
import { buildMcpConfig, SERVER_NAME, serverBaseUrl } from '../claude-code/mcp/service';
import * as adapter from './adapter';
import type { FolderChoice, FolderRef, ShadowPlan } from './model';
import { buildProjectInstructions, buildProjectSettings, buildSessionMetadata, buildWorkspaceConfig, decideAutoAttach, findRemoteRoot, isAutoAttachTarget, isUnderDirectory, mcpConfigFileName, parseAutoAttachMode, planShadow, PROJECT_INSTRUCTIONS_FILE, PROJECT_MCP_CONFIG_FILE, PROJECT_SETTINGS_DIR, PROJECT_SETTINGS_FILE, sessionMarkerFileName, sessionMetadataFileName } from './service';

/** 공식 Claude Code 확장 ID. */
export const CLAUDE_EXTENSION_ID = 'anthropic.claude-code';

const ENDPOINT_KEY_PREFIX = 'airlock.endpoint.';
const FOLDER_CHOICE_KEY_PREFIX = 'airlock.folderChoice.';
const SKIP_AUTO_ATTACH_KEY_PREFIX = 'airlock.skipAutoAttach.';
const TOKEN_BYTES = 32;

const AUTO_ATTACH_PROMPT = 'Airlock: Run Claude Code locally for this remote folder? Files and commands stay on the remote host.';
const ATTACH_ACTION = 'Attach';
const ALWAYS_ACTION = 'Always for This Folder';
const NOT_NOW_ACTION = 'Not Now';
const NEVER_ACTION = 'Never for This Folder';

/** 현재 창이 airlock 이 생성한 워크스페이스 파일로 열려 있는지 확인한다. */
export function isAirlockWorkspace(context: vscode.ExtensionContext): boolean {
    const file = vscode.workspace.workspaceFile;
    return file !== undefined && isUnderDirectory(file.fsPath, adapter.workspacesRoot(context).fsPath);
}

/** shadow 디렉터리 URI. */
export function shadowUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(adapter.shadowsRoot(context), plan.dirName);
}

/** MCP 설정 파일 URI. */
export function mcpConfigUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(adapter.shadowsRoot(context), mcpConfigFileName(plan.dirName));
}

/** wrapper 가 남기는 세션 표시 파일 URI. */
export function sessionMarkerUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(adapter.shadowsRoot(context), sessionMarkerFileName(plan.dirName));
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
    await adapter.ensureDirectory(settingsDir);
    // wrapper 가 --mcp-config 로 같은 이름의 서버를 넘기면 CLI 는 그쪽을 쓰고 하나로 합친다 (CLI 2.1.301 확인).
    const mcpChanged = await adapter.writeJsonIfChanged(vscode.Uri.joinPath(shadowUri, PROJECT_MCP_CONFIG_FILE), buildMcpConfig(endpoint));
    const settingsChanged = await adapter.writeJsonIfChanged(vscode.Uri.joinPath(settingsDir, PROJECT_SETTINGS_FILE), buildProjectSettings(SERVER_NAME, hooks));
    return mcpChanged || settingsChanged;
}

/**
 * shadow 디렉터리와 그 안의 프로젝트 지침(CLAUDE.md)·프로젝트 설정, MCP 설정, wrapper 용 세션 메타데이터, 워크스페이스 파일을 기록한다.
 * 기록한 워크스페이스 파일의 URI 를 반환한다.
 */
async function writeSessionFiles(context: vscode.ExtensionContext, remote: FolderRef): Promise<vscode.Uri> {
    const plan = planShadow(remote);
    const remoteUri = adapter.toUri(remote);
    const shadowUri = shadowUriFor(context, plan);
    const mcpConfigUri = mcpConfigUriFor(context, plan);
    const metadataUri = vscode.Uri.joinPath(adapter.shadowsRoot(context), sessionMetadataFileName(plan.dirName));
    const workspaceDir = vscode.Uri.joinPath(adapter.workspacesRoot(context), plan.dirName);
    const workspaceUri = vscode.Uri.joinPath(workspaceDir, plan.workspaceFileName);
    await adapter.ensureDirectory(shadowUri);
    await adapter.ensureDirectory(workspaceDir);
    const endpoint = await ensureEndpoint(context, plan);
    await adapter.writeText(vscode.Uri.joinPath(shadowUri, PROJECT_INSTRUCTIONS_FILE), buildProjectInstructions(plan));
    await writeProjectSettings(context, plan, endpoint);
    await adapter.writeJson(mcpConfigUri, buildMcpConfig(endpoint));
    await adapter.writeJson(metadataUri, buildSessionMetadata(plan, shadowUri.fsPath, [remoteUri.fsPath], mcpConfigUri.fsPath));
    await adapter.writeJson(workspaceUri, buildWorkspaceConfig(plan, shadowUri.toString(), [{ uri: remoteUri.toString() }], CLAUDE_EXTENSION_ID));
    logger().info(`session files remote=${plan.remoteAuthority}${plan.remotePath} shadow=${shadowUri.fsPath} metadata=${metadataUri.fsPath} workspace=${workspaceUri.fsPath}`);
    return workspaceUri;
}

/**
 * airlock 워크스페이스 창이 열릴 때 프로젝트 지침과 세션 메타데이터를 현재 airlock 정책으로 갱신한다.
 * 내용이 다를 때만 교체하므로 airlock 이 업데이트된 경우에만 실제로 기록된다.
 * 프록시 서버를 시작하기 전에 호출해야 한다. wrapper 는 서버가 준비된 뒤 메타데이터를 다시 읽는다.
 */
export async function refreshSessionFiles(context: vscode.ExtensionContext, remote: FolderRef, endpoint: ServerEndpoint): Promise<void> {
    const plan = planShadow(remote);
    const shadowUri = shadowUriFor(context, plan);
    const metadataUri = vscode.Uri.joinPath(adapter.shadowsRoot(context), sessionMetadataFileName(plan.dirName));
    await adapter.ensureDirectory(shadowUri);
    const instructionsChanged = await adapter.writeTextIfChanged(vscode.Uri.joinPath(shadowUri, PROJECT_INSTRUCTIONS_FILE), buildProjectInstructions(plan));
    const settingsChanged = await writeProjectSettings(context, plan, endpoint);
    const metadataChanged = await adapter.writeJsonIfChanged(metadataUri, buildSessionMetadata(plan, shadowUri.fsPath, [adapter.toUri(remote).fsPath], mcpConfigUriFor(context, plan).fsPath));
    if (instructionsChanged || settingsChanged || metadataChanged) {
        logger().info(`session files refreshed instructions=${instructionsChanged} settings=${settingsChanged} metadata=${metadataChanged}`);
    }
}

/** 세션 파일을 기록하고 airlock 워크스페이스로 현재 창을 전환한다. */
async function attachRemote(context: vscode.ExtensionContext, remote: FolderRef): Promise<void> {
    await adapter.openInCurrentWindow(await writeSessionFiles(context, remote));
}

/**
 * attach 명령. 원격 단일 폴더 창을 shadow 워크스페이스로 전환한다.
 * 이미 airlock 워크스페이스로 열린 창이면 세션 파일만 다시 기록한다. 새 대화부터 반영된다.
 */
export async function attach(context: vscode.ExtensionContext): Promise<void> {
    if (!vscode.env.remoteName) {
        vscode.window.showWarningMessage('Airlock: attach is only available in a remote window.');
        return;
    }
    const attached = isAirlockWorkspace(context);
    if (!attached && vscode.workspace.workspaceFile) {
        vscode.window.showWarningMessage('Airlock: attach currently supports single-folder remote windows only.');
        return;
    }
    const remote = findRemoteRoot(adapter.currentFolders());
    if (!remote) {
        vscode.window.showWarningMessage('Airlock: no remote workspace folder found.');
        return;
    }
    if (!attached) {
        await attachRemote(context, remote);
        return;
    }
    await writeSessionFiles(context, remote);
    vscode.window.showInformationMessage('Airlock: session files refreshed. Start a new Claude conversation to apply them.');
}

/**
 * detach 명령. airlock 워크스페이스로 열린 창을 원래의 원격 단일 폴더 창으로 되돌린다.
 * 다시 열린 창에서 자동 attach 가 곧바로 되돌리지 않도록 한 번 건너뛰기를 기록한다. 워크스페이스 파일은 다음 attach 에 재사용한다.
 */
export async function detach(context: vscode.ExtensionContext): Promise<void> {
    if (!isAirlockWorkspace(context)) {
        vscode.window.showWarningMessage('Airlock: this window was not attached by Airlock.');
        return;
    }
    const remote = findRemoteRoot(adapter.currentFolders());
    if (!remote) {
        vscode.window.showWarningMessage('Airlock: no remote workspace folder found.');
        return;
    }
    await context.globalState.update(`${SKIP_AUTO_ATTACH_KEY_PREFIX}${planShadow(remote).dirName}`, true);
    logger().info(`detach: reopening ${remote.authority}${remote.path} as a single folder window`);
    await adapter.openInCurrentWindow(adapter.toUri(remote));
}

/**
 * 원격 단일 폴더 창이 열리면 설정과 폴더별 선택에 따라 attach 하거나 사용자에게 묻는다.
 * 창을 연 방법(최근 항목, Remote Explorer, SSH 별칭)과 무관하게 동작한다.
 */
export async function autoAttach(context: vscode.ExtensionContext): Promise<void> {
    const folders = adapter.currentFolders();
    if (!isAutoAttachTarget(vscode.env.remoteName, vscode.workspace.workspaceFile !== undefined, folders)) {
        return;
    }
    const remote = folders[0];
    const plan = planShadow(remote);
    const skipKey = `${SKIP_AUTO_ATTACH_KEY_PREFIX}${plan.dirName}`;
    const folderKey = `${FOLDER_CHOICE_KEY_PREFIX}${plan.dirName}`;
    const skipOnce = context.globalState.get<boolean>(skipKey) === true;
    if (skipOnce) {
        await context.globalState.update(skipKey, undefined);
    }
    const decision = decideAutoAttach(parseAutoAttachMode(adapter.autoAttachSetting()), context.globalState.get<FolderChoice>(folderKey), skipOnce);
    logger().info(`auto attach remote=${plan.remoteAuthority}${plan.remotePath} decision=${decision}`);
    if (decision === 'none') {
        return;
    }
    if (decision === 'ask') {
        const choice = await vscode.window.showInformationMessage(AUTO_ATTACH_PROMPT, ATTACH_ACTION, ALWAYS_ACTION, NOT_NOW_ACTION, NEVER_ACTION);
        logger().info(`auto attach choice=${choice ?? '<dismissed>'}`);
        if (choice === NEVER_ACTION) {
            await context.globalState.update(folderKey, 'never');
            return;
        }
        if (choice === ALWAYS_ACTION) {
            await context.globalState.update(folderKey, 'always');
        } else if (choice !== ATTACH_ACTION) {
            return;
        }
    }
    await attachRemote(context, remote);
}
