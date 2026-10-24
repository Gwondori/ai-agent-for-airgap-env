/**
 * vscode API 경계. 워크스페이스 폴더 조회, 저장소 경로, 파일 기록, 창 전환을 담당한다.
 */

import * as vscode from 'vscode';

import type { FolderRef } from './model';

const CONFIG_SECTION = 'airlock';
const STORAGE_ROOT_KEY = 'storageRoot';
const AUTO_ATTACH_KEY = 'autoAttach';
const SHADOWS_DIR_NAME = 'shadows';
const WORKSPACES_DIR_NAME = 'workspaces';
const REMOTE_SECTION = 'remote';
const EXTENSION_KIND_KEY = 'extensionKind';
const OPEN_FOLDER_COMMAND = 'vscode.openFolder';
const JSON_INDENT = 4;
const TEMP_SUFFIX = '.tmp';
const WORKSPACE_FILE_EXTENSION = '.code-workspace';

/** vscode URI 를 FolderRef 로 변환한다. */
export function toFolderRef(uri: vscode.Uri): FolderRef {
    return { scheme: uri.scheme, authority: uri.authority, path: uri.path };
}

/** FolderRef 를 vscode URI 로 변환한다. */
export function toUri(folder: FolderRef): vscode.Uri {
    return vscode.Uri.from({ scheme: folder.scheme, authority: folder.authority, path: folder.path });
}

/** 현재 워크스페이스 폴더 목록을 순서대로 반환한다. */
export function currentFolders(): FolderRef[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => toFolderRef(folder.uri));
}

/**
 * airlock 저장소 루트를 file 스킴으로 반환한다. 설정값이 있으면 우선하고, 없으면 globalStorageUri 를 사용한다.
 * globalStorageUri 는 vscode-userdata 스킴으로 주어질 수 있으므로 워크스페이스 파일에 쓰기 전에 file 스킴으로 맞춘다.
 */
export function storageRoot(context: vscode.ExtensionContext): vscode.Uri {
    return vscode.Uri.file(storageRootOverride() ?? context.globalStorageUri.fsPath);
}

/** airlock.storageRoot 설정 값. 비어 있으면 undefined. */
export function storageRootOverride(): string | undefined {
    const value = vscode.workspace.getConfiguration(CONFIG_SECTION).get<string>(STORAGE_ROOT_KEY, '').trim();
    return value === '' ? undefined : value;
}

/** airlock.autoAttach 설정의 원시 값을 읽는다. 해석은 service 의 parseAutoAttachMode 가 담당한다. */
export function autoAttachSetting(): unknown {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get(AUTO_ATTACH_KEY);
}

/** shadow 폴더들의 상위 디렉터리. */
export function shadowsRoot(context: vscode.ExtensionContext): vscode.Uri {
    return vscode.Uri.joinPath(storageRoot(context), SHADOWS_DIR_NAME);
}

/** airlock 이 생성한 워크스페이스 파일들의 상위 디렉터리. */
export function workspacesRoot(context: vscode.ExtensionContext): vscode.Uri {
    return vscode.Uri.joinPath(storageRoot(context), WORKSPACES_DIR_NAME);
}

/** 디렉터리를 생성한다. 이미 있으면 그대로 둔다. */
export async function ensureDirectory(uri: vscode.Uri): Promise<void> {
    await vscode.workspace.fs.createDirectory(uri);
}

/** UTF-8 파일을 읽는다. 없거나 읽을 수 없으면 undefined. */
export async function readText(uri: vscode.Uri): Promise<string | undefined> {
    try {
        return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    } catch {
        return undefined;
    }
}

/** airlock 이 만든 워크스페이스 파일 목록(<저장소>/workspaces/<hash>/*.code-workspace). 디렉터리가 없으면 빈 목록. */
export async function listWorkspaceFiles(context: vscode.ExtensionContext): Promise<vscode.Uri[]> {
    const root = workspacesRoot(context);
    let dirs: [string, vscode.FileType][];
    try {
        dirs = await vscode.workspace.fs.readDirectory(root);
    } catch {
        return [];
    }
    const files: vscode.Uri[] = [];
    for (const [name, type] of dirs) {
        if (type !== vscode.FileType.Directory) {
            continue;
        }
        const dir = vscode.Uri.joinPath(root, name);
        const entries = await vscode.workspace.fs.readDirectory(dir).then((items) => items, () => [] as [string, vscode.FileType][]);
        files.push(...entries.filter(([file, kind]) => kind === vscode.FileType.File && file.endsWith(WORKSPACE_FILE_EXTENSION)).map(([file]) => vscode.Uri.joinPath(dir, file)));
    }
    return files;
}

/** 문자열을 UTF-8 파일로 기록한다. */
export async function writeText(uri: vscode.Uri, text: string): Promise<void> {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text, 'utf8'));
}

function toJsonText(value: unknown): string {
    return `${JSON.stringify(value, null, JSON_INDENT)}\n`;
}

/** 값을 JSON 파일로 기록한다. */
export async function writeJson(uri: vscode.Uri, value: unknown): Promise<void> {
    await writeText(uri, toJsonText(value));
}

/**
 * 파일 내용이 다를 때만 기록한다. 기록했으면 true 를 반환한다.
 * 같은 디렉터리의 임시 파일에 쓴 뒤 이름을 바꿔 교체하므로, 동시에 읽는 wrapper 나 CLI 가 쓰다 만 내용을 보지 않는다.
 */
export async function writeTextIfChanged(uri: vscode.Uri, text: string): Promise<boolean> {
    try {
        if (Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8') === text) {
            return false;
        }
    } catch {
        // 파일이 없으면 새로 기록한다.
    }
    const temp = uri.with({ path: `${uri.path}${TEMP_SUFFIX}` });
    await writeText(temp, text);
    await vscode.workspace.fs.rename(temp, uri, { overwrite: true });
    return true;
}

/** 파일 내용이 다를 때만 JSON 으로 기록한다. 기록했으면 true 를 반환한다. */
export async function writeJsonIfChanged(uri: vscode.Uri, value: unknown): Promise<boolean> {
    return writeTextIfChanged(uri, toJsonText(value));
}

/** 폴더 또는 워크스페이스 파일을 현재 창에서 연다. 창이 다시 로드된다. */
export async function openInCurrentWindow(uri: vscode.Uri): Promise<void> {
    await vscode.commands.executeCommand(OPEN_FOLDER_COMMAND, uri, { forceReuseWindow: true });
}

/** remote.extensionKind 의 출처별 값을 진단용 문자열로 반환한다. */
export function describeExtensionKindSetting(): string {
    const info = vscode.workspace.getConfiguration(REMOTE_SECTION).inspect(EXTENSION_KIND_KEY);
    return `user=${JSON.stringify(info?.globalValue)} workspace=${JSON.stringify(info?.workspaceValue)}`;
}
