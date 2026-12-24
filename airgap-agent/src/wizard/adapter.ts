/**
 * Setup page I/O. State shared between windows is exchanged through files in this extension's storage.
 *
 * - Window alive marker (`windows/<window ID>.alive`): refreshed periodically so that, when there is no other window, the window that starts knows it is a new VS Code session.
 * - Marker that the setup page was shown in this session: only the window that creates it first shows the page.
 * - Move request: left when opening a remote folder in a new window; the window that opens that folder continues the move.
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
/** Characters in a window ID that cannot be used in a file name. */
const UNSAFE_NAME = /[^A-Za-z0-9-]/g;
const OPEN_FOLDER_COMMAND = 'vscode.openFolder';
/** Code of vscode.FileSystemError. */
const FILE_NOT_FOUND = 'FileNotFound';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
/** Backup settings for conversation moves. Kept in sync with contributes.configuration in package.json. */
const BACKUP_SECTION = 'airgapAgent.migration.backup';
const BACKUP_ENABLED_KEY = 'enabled';
const BACKUP_FOLDER_KEY = 'folder';
const UNTITLED_SCHEME = 'untitled';
/** Full name of the backup folder setting. Used in messages. */
export const BACKUP_FOLDER_SETTING = `${BACKUP_SECTION}.${BACKUP_FOLDER_KEY}`;
/**
 * Remote folders (old shadow names) whose chats the user keeps on this computer. The chats are on this computer only, so it is not put in settings sync.
 */
const KEPT_LOCAL_STATE = 'airgapAgent.migration.keptLocal';

/** Remote folders (old shadow names) whose chats the user keeps on this computer. */
export function keptLocalFolders(context: vscode.ExtensionContext): string[] {
    const value = context.globalState.get<unknown>(KEPT_LOCAL_STATE);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export async function saveKeptLocalFolders(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
    await context.globalState.update(KEPT_LOCAL_STATE, ids);
}

/** Remote workspace folder of this window. */
export interface WindowRemoteFolder extends RemoteFolder {
    uri: vscode.Uri;
}

/** Remote folders opened in this window. */
export function remoteFolders(): WindowRemoteFolder[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === REMOTE_SCHEME).map((folder) => ({ authority: folder.uri.authority, path: folder.uri.path, uri: folder.uri }));
}

/** Workspace folder info of this window. Used to decide whether it is an old Airlock workspace. */
export function workspaceFolderInfos(): WorkspaceFolderInfo[] {
    return (vscode.workspace.workspaceFolders ?? []).map((folder) => ({ scheme: folder.uri.scheme, authority: folder.uri.authority, path: folder.uri.path, fsPath: folder.uri.fsPath }));
}

/** Remote folder URI. */
export function remoteFolderUri(folder: RemoteFolder): vscode.Uri {
    return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: folder.authority, path: folder.path });
}

/** ID of this window. Converts the per-window session ID chosen by VS Code into a usable file name. */
export function windowId(): string {
    return vscode.env.sessionId.replace(UNSAFE_NAME, '_');
}

/** Refreshes the window alive marker periodically. Removes it when the window closes. */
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

    /** Removes the marker when the window closes. The extension host ends soon, so it is removed synchronously without waiting for async work. */
    dispose(): void {
        clearInterval(this.timer);
        try {
            unlinkSync(this.file);
        } catch {
            // Leave as is if it is already gone.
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

/** Time another window last marked itself alive. */
export interface WindowMark {
    id: string;
    time: number;
}

/** Alive markers of other windows. Removes stale markers (from windows that exited abnormally). */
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

/** ID of the window that created the 'shown in this session' marker. undefined if there is no marker. */
export async function readShownMarker(file: string): Promise<string | undefined> {
    const text = await readTextFile(file);
    return text?.trim();
}

/** Creates the 'shown in this session' marker with this window's ID. false if another window created it first. */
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
 * Whether the folder was confirmed missing. true if it does not exist or is not a folder. false if it could not be checked for another reason, such as a connection error, so the real error shows up in the next step.
 * A remote folder can be checked only from a window connected to that host.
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

/** Opens a remote folder. If newWindow is false, opens it in this window. */
export async function openRemoteFolder(uri: vscode.Uri, newWindow: boolean): Promise<void> {
    await vscode.commands.executeCommand(OPEN_FOLDER_COMMAND, uri, newWindow ? { forceNewWindow: true } : { forceReuseWindow: true });
}

export async function reloadWindow(): Promise<void> {
    await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
}

/** Modal confirmation. true if the user picks action. */
export async function confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/** Confirmation with several actions. Returns the chosen action, or undefined if dismissed. */
export async function choose(message: string, detail: string, actions: string[]): Promise<string | undefined> {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...actions);
}

/** Opens a remote file in the editor. If it does not exist, opens an untitled document at that path so it is created when the user saves. */
export async function openRemoteFile(uri: vscode.Uri): Promise<void> {
    try {
        await vscode.workspace.fs.stat(uri);
        await vscode.window.showTextDocument(uri);
    } catch {
        await vscode.window.showTextDocument(uri.with({ scheme: UNTITLED_SCHEME }));
    }
}

/** Backup settings for conversation moves. folder is the value resolved to an absolute path on the local machine, or undefined if empty or not absolute. raw is the value written in the settings. */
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

/** Saves the chosen backup folder to the user settings. */
export async function saveBackupFolder(folder: string): Promise<void> {
    await vscode.workspace.getConfiguration(BACKUP_SECTION).update(BACKUP_FOLDER_KEY, folder, vscode.ConfigurationTarget.Global);
}

/** Lets the user pick a folder on the local machine. Starts from the file scheme so the local file dialog opens even in a remote window. undefined if none is chosen. */
export async function pickLocalFolder(title: string, openLabel: string): Promise<string | undefined> {
    const picked = await vscode.window.showOpenDialog({ title, openLabel, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, defaultUri: vscode.Uri.file(os.homedir()) });
    const uri = picked?.[0];
    return uri?.scheme === 'file' ? uri.fsPath : undefined;
}

/** Checks that the folder can be created and written to. undefined if it can, otherwise the reason. */
export async function checkWritableFolder(dir: string): Promise<string | undefined> {
    try {
        await mkdir(dir, { recursive: true });
        await access(dir, fsConstants.W_OK);
        return undefined;
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}
