/**
 * shadow 워크스페이스 전환 경계. attach/detach 명령과 자동 attach 를 처리한다.
 *
 * attach 는 에이전트별 세션 파일과, shadow 폴더·원격 폴더·창 전용 설정을 담은 워크스페이스 파일을 기록한 뒤 현재 창에서 연다.
 * detach 는 원격 폴더를 단일 폴더 창으로 다시 연다.
 * 이 모듈은 에이전트를 직접 알지 않는다. 에이전트별 세션 파일은 호출하는 쪽이 넘긴 AgentSession 이 기록한다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import * as adapter from './adapter';
import type { FolderChoice, FolderRef, ShadowPlan } from './model';
import { buildWorkspaceConfig, decideAutoAttach, findRemoteRoot, isAutoAttachTarget, isUnderDirectory, migrateWorkspaceConfig, parseAutoAttachMode, planShadow } from './service';

const WINDOWS_PLATFORM = 'win32';
const FOLDER_CHOICE_KEY_PREFIX = 'airlock.folderChoice.';
const SKIP_AUTO_ATTACH_KEY_PREFIX = 'airlock.skipAutoAttach.';

const AUTO_ATTACH_PROMPT = 'Airlock: Run Claude Code and Codex locally for this remote folder? Files and commands stay on the remote host.';
const ATTACH_ACTION = 'Attach';
const ALWAYS_ACTION = 'Always for This Folder';
const NOT_NOW_ACTION = 'Not Now';
const NEVER_ACTION = 'Never for This Folder';

/** 에이전트(공식 확장)별 airlock 세션 준비. */
export interface AgentSession {
    /** 공식 확장 ID. airlock 워크스페이스에서 이 확장을 로컬(UI) 확장 호스트에서 실행시킨다. */
    extensionId: string;
    /** shadow 안과 옆에 이 에이전트의 세션 파일을 기록한다. attach 할 때 워크스페이스 파일보다 먼저 호출한다. */
    writeSessionFiles(context: vscode.ExtensionContext, remote: FolderRef): Promise<void>;
}

/** 현재 창이 airlock 이 생성한 워크스페이스 파일로 열려 있는지 확인한다. */
export function isAirlockWorkspace(context: vscode.ExtensionContext): boolean {
    const file = vscode.workspace.workspaceFile;
    return file !== undefined && isUnderDirectory(file.fsPath, adapter.workspacesRoot(context).fsPath);
}

/** shadow 디렉터리 URI. */
export function shadowUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(adapter.shadowsRoot(context), plan.dirName);
}

/** shadow 디렉터리, 에이전트별 세션 파일, 워크스페이스 파일을 기록한다. 기록한 워크스페이스 파일의 URI 를 반환한다. */
async function writeSessionFiles(context: vscode.ExtensionContext, remote: FolderRef, agents: readonly AgentSession[]): Promise<vscode.Uri> {
    const plan = planShadow(remote);
    const remoteUri = adapter.toUri(remote);
    const shadowUri = shadowUriFor(context, plan);
    const workspaceDir = vscode.Uri.joinPath(adapter.workspacesRoot(context), plan.dirName);
    const workspaceUri = vscode.Uri.joinPath(workspaceDir, plan.workspaceFileName);
    await adapter.ensureDirectory(shadowUri);
    await adapter.ensureDirectory(workspaceDir);
    for (const agent of agents) {
        await agent.writeSessionFiles(context, remote);
    }
    await adapter.writeJson(workspaceUri, buildWorkspaceConfig(plan, shadowUri.toString(), [{ uri: remoteUri.toString() }], agents.map((agent) => agent.extensionId)));
    logger().info(`session files remote=${plan.remoteAuthority}${plan.remotePath} shadow=${shadowUri.fsPath} workspace=${workspaceUri.fsPath}`);
    return workspaceUri;
}

/** 세션 파일을 기록하고 airlock 워크스페이스로 현재 창을 전환한다. */
async function attachRemote(context: vscode.ExtensionContext, remote: FolderRef, agents: readonly AgentSession[]): Promise<void> {
    await adapter.openInCurrentWindow(await writeSessionFiles(context, remote, agents));
}

/**
 * attach 명령. 원격 단일 폴더 창을 shadow 워크스페이스로 전환한다.
 * 이미 airlock 워크스페이스로 열린 창이면 세션 파일만 다시 기록한다. 새 대화부터 반영된다.
 */
export async function attach(context: vscode.ExtensionContext, agents: readonly AgentSession[]): Promise<void> {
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
        await attachRemote(context, remote, agents);
        return;
    }
    await writeSessionFiles(context, remote, agents);
    vscode.window.showInformationMessage('Airlock: session files refreshed. Start a new conversation to apply them.');
}

/**
 * 이전 버전이 만든 워크스페이스 파일을 현재 규칙(에이전트별 로컬 실행 설정, shadow 표시 이름)으로 고친다. 여러 번 실행해도 결과가 같다.
 * JSON 으로 읽을 수 없는 파일(사용자가 주석을 넣은 경우 등)은 건드리지 않는다. 경로는 바꾸지 않으므로 Claude Code 대화 목록은 유지된다.
 * 현재 창의 워크스페이스 파일을 고쳤으면 true 를 반환한다. 실행 위치 설정은 창을 다시 열어야 적용된다.
 */
export async function migrateWorkspaceFiles(context: vscode.ExtensionContext, agents: readonly AgentSession[]): Promise<boolean> {
    const log = logger();
    const current = vscode.workspace.workspaceFile?.fsPath;
    const isCurrent = (uri: vscode.Uri) => current !== undefined && (process.platform === WINDOWS_PLATFORM ? uri.fsPath.toLowerCase() === current.toLowerCase() : uri.fsPath === current);
    const extensionIds = agents.map((agent) => agent.extensionId);
    let currentChanged = false;
    for (const uri of await adapter.listWorkspaceFiles(context)) {
        const text = await adapter.readText(uri);
        let raw: unknown;
        try {
            raw = JSON.parse(text ?? '');
        } catch {
            log.warn(`workspace migration skipped (not plain JSON): ${uri.fsPath}`);
            continue;
        }
        const migrated = migrateWorkspaceConfig(raw, extensionIds);
        if (migrated && (await adapter.writeJsonIfChanged(uri, migrated))) {
            log.info(`workspace migrated: ${uri.fsPath}`);
            currentChanged = currentChanged || isCurrent(uri);
        }
    }
    return currentChanged;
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
export async function autoAttach(context: vscode.ExtensionContext, agents: readonly AgentSession[]): Promise<void> {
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
    await attachRemote(context, remote, agents);
}
