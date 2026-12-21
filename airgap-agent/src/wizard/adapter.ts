/**
 * 처음 실행 마법사 입출력. 창 사이에서 나누는 상태는 이 확장 저장소의 파일로 주고받는다.
 *
 * - 창이 살아 있다는 표시(`windows/<창 ID>.alive`): 주기적으로 갱신해, 다른 창이 없을 때 켜진 창이 새 VS Code 실행임을 안다.
 * - 이번 실행에 마법사를 띄웠다는 표시: 먼저 만든 창 하나만 띄운다.
 * - 이전 요청: 원격 폴더를 새 창으로 열 때 남기고, 그 폴더를 연 창이 이어서 옮긴다.
 */

import { constants as fsConstants, unlinkSync } from 'node:fs';
import { access, mkdir, open, readdir, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../core/files';
import { resolveBackupFolder } from '../core/migration/service';
import { REMOTE_SCHEME } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import type { WorkspaceFolderInfo } from '../legacy/service';
import type { PendingMove } from './model';
import { parsePendingMove } from './service';

const ALIVE_SUFFIX = '.alive';
const ALREADY_EXISTS = 'EEXIST';
/** 창 ID 에서 파일 이름에 쓸 수 없는 글자. */
const UNSAFE_NAME = /[^A-Za-z0-9-]/g;
const OPEN_FOLDER_COMMAND = 'vscode.openFolder';
/** vscode.FileSystemError 의 code. */
const FILE_NOT_FOUND = 'FileNotFound';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
/** 대화 이전 백업 설정. package.json 의 contributes.configuration 과 맞춘다. */
const BACKUP_SECTION = 'airgapAgent.migration.backup';
const BACKUP_ENABLED_KEY = 'enabled';
const BACKUP_FOLDER_KEY = 'folder';
const UNTITLED_SCHEME = 'untitled';
/** 백업 폴더 설정의 전체 이름. 안내 문구에 쓴다. */
export const BACKUP_FOLDER_SETTING = `${BACKUP_SECTION}.${BACKUP_FOLDER_KEY}`;

/** 이 창의 원격 워크스페이스 폴더. */
export interface WindowRemoteFolder extends RemoteFolder {
    uri: vscode.Uri;
}

/** 이 창이 연 원격 폴더들. */
export function remoteFolders(): WindowRemoteFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === REMOTE_SCHEME).map((folder) => ({ authority: folder.uri.authority, path: folder.uri.path, uri: folder.uri }));
}

/** 이 창의 워크스페이스 폴더 정보. 옛 Airlock 워크스페이스인지 판단하는 데 쓴다. */
export function workspaceFolderInfos(): WorkspaceFolderInfo[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => ({ scheme: folder.uri.scheme, authority: folder.uri.authority, path: folder.uri.path, fsPath: folder.uri.fsPath }));
}

/** 원격 폴더 URI. */
export function remoteFolderUri(folder: RemoteFolder): vscode.Uri {
    return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: folder.authority, path: folder.path });
}

/** 이 창의 ID. VS Code 가 창마다 정하는 세션 ID 를 파일 이름으로 쓸 수 있게 바꾼다. */
export function windowId(): string {
    return vscode.env.sessionId.replace(UNSAFE_NAME, '_');
}

/** 창이 살아 있다는 표시를 주기적으로 갱신한다. 창이 닫히면 지운다. */
export class WindowHeartbeat implements vscode.Disposable {
    private timer: NodeJS.Timeout | undefined;
    private readonly file: string;

    constructor(dir: string, id: string, private readonly intervalMs: number) {
        this.file = path.join(dir, `${id}${ALIVE_SUFFIX}`);
    }

    async start(): Promise<void> {
        await mkdir(path.dirname(this.file), { recursive: true });
        await this.touch();
        this.timer = setInterval(() => void this.touch(), this.intervalMs);
    }

    /** 창이 닫힐 때 표시를 지운다. 확장 호스트가 곧 끝나므로 비동기 작업을 기다리지 않도록 동기로 지운다. */
    dispose(): void {
        clearInterval(this.timer);
        try {
            unlinkSync(this.file);
        } catch {
            // 이미 없으면 그대로 둔다.
        }
    }

    private async touch(): Promise<void> {
        try {
            const now = new Date();
            await writeFile(this.file, '');
            await utimes(this.file, now, now);
        } catch (err) {
            logger().debug(`heartbeat failed: ${err}`);
        }
    }
}

/** 다른 창이 마지막으로 살아 있다고 표시한 시각. */
export interface WindowMark {
    id: string;
    time: number;
}

/** 다른 창들의 살아 있다는 표시. 오래된 표시(비정상 종료한 창)는 지운다. */
export async function otherWindows(dir: string, ownId: string, discardMs: number): Promise<WindowMark[]> {
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return [];
    }
    const now = Date.now();
    const marks: WindowMark[] = [];
    for (const name of names) {
        if (!name.endsWith(ALIVE_SUFFIX) || name === `${ownId}${ALIVE_SUFFIX}`) {
            continue;
        }
        const file = path.join(dir, name);
        const info = await stat(file).catch(() => undefined);
        if (!info) {
            continue;
        }
        if (now - info.mtimeMs > discardMs) {
            await unlink(file).catch(() => undefined);
            continue;
        }
        marks.push({ id: name.slice(0, -ALIVE_SUFFIX.length), time: info.mtimeMs });
    }
    return marks;
}

/** "이번 실행에 띄움" 표시를 만든 창의 ID. 표시가 없으면 undefined. */
export async function readShownMarker(file: string): Promise<string | undefined> {
    const text = await readTextFile(file);
    return text?.trim();
}

/** "이번 실행에 띄움" 표시를 이 창의 ID 로 만든다. 다른 창이 먼저 만들었으면 false. */
export async function claimShownMarker(file: string, id: string): Promise<boolean> {
    await mkdir(path.dirname(file), { recursive: true });
    try {
        const handle = await open(file, 'wx');
        await handle.writeFile(id);
        await handle.close();
        return true;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === ALREADY_EXISTS) {
            return false;
        }
        throw err;
    }
}

export async function deleteFile(file: string): Promise<void> {
    await unlink(file).catch(() => undefined);
}

export async function readPendingMove(file: string): Promise<PendingMove | undefined> {
    const text = await readTextFile(file);
    return text === undefined ? undefined : parsePendingMove(text);
}

export async function writePendingMove(file: string, pending: PendingMove): Promise<void> {
    await writeJsonFile(file, pending);
}

/**
 * 폴더가 없다고 확인됐는지. 없거나 폴더가 아니면 true. 연결 오류 등 다른 이유로 확인하지 못하면 false 로 보고 다음 단계에서 실제 오류가 드러나게 한다.
 * 원격 폴더는 그 호스트에 연결된 창에서만 확인할 수 있다.
 */
export async function isMissingFolder(uri: vscode.Uri): Promise<boolean> {
    try {
        return ((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) === 0;
    } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === FILE_NOT_FOUND) {
            return true;
        }
        logger().warn(`could not check ${uri.toString()}: ${err}`);
        return false;
    }
}

/** 원격 폴더를 연다. newWindow 가 false 면 이 창에서 연다. */
export async function openRemoteFolder(uri: vscode.Uri, newWindow: boolean): Promise<void> {
    await vscode.commands.executeCommand(OPEN_FOLDER_COMMAND, uri, newWindow ? { forceNewWindow: true } : { forceReuseWindow: true });
}

export async function reloadWindow(): Promise<void> {
    await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
}

/** 모달 확인 창. 사용자가 action 을 고르면 true. */
export async function confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/** 동작을 여럿 둔 확인 창. 고른 동작을 반환하고, 닫으면 undefined. */
export async function choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...actions);
}

/** 원격 파일을 편집기로 연다. 없으면 그 경로의 제목 없는 문서로 열어, 사용자가 저장하면 만들어지게 한다. */
export async function openRemoteFile(uri: vscode.Uri): Promise<void> {
    try {
        await vscode.workspace.fs.stat(uri);
        await vscode.window.showTextDocument(uri);
    } catch {
        await vscode.window.showTextDocument(uri.with({ scheme: UNTITLED_SCHEME }));
    }
}

/** 대화 이전 백업 설정. folder 는 PC 의 절대경로로 바꾼 값이고, 비었거나 절대경로가 아니면 undefined. raw 는 설정에 적힌 값이다. */
export interface BackupSettings {
    enabled: boolean;
    folder: string | undefined;
    raw: string;
}

export function backupSettings(): BackupSettings {
    const config = vscode.workspace.getConfiguration(BACKUP_SECTION);
    const raw = config.get<unknown>(BACKUP_FOLDER_KEY);
    return { enabled: config.get<boolean>(BACKUP_ENABLED_KEY) === true, folder: resolveBackupFolder(raw, os.homedir(), path), raw: typeof raw === 'string' ? raw : '' };
}

/** 고른 백업 폴더를 사용자 설정에 저장한다. */
export async function saveBackupFolder(folder: string): Promise<void> {
    await vscode.workspace.getConfiguration(BACKUP_SECTION).update(BACKUP_FOLDER_KEY, folder, vscode.ConfigurationTarget.Global);
}

/** PC 의 폴더를 고르게 한다. 원격 창에서도 PC 의 파일 창을 열도록 file 스킴으로 시작한다. 고르지 않으면 undefined. */
export async function pickLocalFolder(title: string, openLabel: string): Promise<string | undefined> {
    const picked = await vscode.window.showOpenDialog({ title, openLabel, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vscode.Uri.file(os.homedir()) });
    const uri = picked?.[0];
    return uri?.scheme === 'file' ? uri.fsPath : undefined;
}

/** 폴더를 만들고 쓸 수 있는지 확인한다. 쓸 수 있으면 undefined, 아니면 이유. */
export async function checkWritableFolder(dir: string): Promise<string | undefined> {
    try {
        await mkdir(dir, { recursive: true });
        await access(dir, fsConstants.W_OK);
        return undefined;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}
