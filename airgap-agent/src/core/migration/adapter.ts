/**
 * Shared I/O for conversation history moves. Used by both the Claude Code and Codex moves.
 * Local files are handled with node:fs, and remote files with vscode.workspace.fs (the remote file system provider).
 */

import { mkdir, open, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../files';
import type { FinishedMigration } from './model';
import { contentDigest, FINISHED_LIST_VERSION, lockName, numberedFileName, parseFinishedMigrations, UPLOAD_SUFFIX } from './service';

const FILE_NOT_FOUND = 'FileNotFound';
const FILE_EXISTS = 'FileExists';
const ALREADY_EXISTS = 'EEXIST';
/** Folder that holds move lock files. */
const LOCKS_DIR = 'locks';
const LOCK_SUFFIX = '.lock';
/** Age after which a move lock file is treated as abandoned. A lock remains if a window closes during a move. */
const LOCK_STALE_MS = 60 * 60 * 1000;
/** Maximum number of numbered names to try when a different copy with the same name exists. */
const MAX_BACKUP_NAMES = 100;

/** Size and modification time of a file. undefined if absent. */
export async function statFile(file: string): Promise<{ size: number; mtimeMs: number } | undefined> {
    try {
        const info = await stat(file);
        return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : undefined;
    } catch {
        return undefined;
    }
}

export async function deleteLocalFile(file: string): Promise<void> {
    await unlink(file);
}

/**
 * Copies a local file to the backup location, reads it back, and checks the content is identical. Also sets the modification time to match the original. Returns the path where it was placed.
 * Copies instead of renaming so it works across drives and volumes. If a file of the same name exists, it is reused only when the content is identical;
 * otherwise it is placed under a numbered name. If verification fails, it throws, and the caller does not delete the original.
 */
export async function backupLocalFile(source: string, target: string): Promise<string> {
    const bytes = await readFile(source);
    const digest = contentDigest(bytes);
    const info = await stat(source);
    await mkdir(path.dirname(target), { recursive: true });
    for (let attempt = 0; attempt < MAX_BACKUP_NAMES; attempt += 1) {
        const candidate = attempt === 0 ? target : path.join(path.dirname(target), numberedFileName(path.basename(target), attempt, path));
        const existing = await readFile(candidate).catch(() => undefined);
        if (existing) {
            if (contentDigest(existing) === digest) {
                return candidate;
            }
            continue;
        }
        try {
            await writeFile(candidate, bytes, { flag: 'wx' });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === ALREADY_EXISTS) {
                continue;
            }
            throw err;
        }
        if (contentDigest(await readFile(candidate)) !== digest) {
            throw new Error(`the backup copy ${candidate} does not match the original`);
        }
        await utimes(candidate, info.atime, info.mtime);
        return candidate;
    }
    throw new Error(`no free name for the backup copy of ${target}`);
}

/** Path of the move lock file for a group ID (`<storage>/locks/<hash>.lock`). */
export function lockFile(storageDir: string, id: string): string {
    return path.join(storageDir, LOCKS_DIR, `${lockName(id)}${LOCK_SUFFIX}`);
}

/**
 * Takes the move lock. Keeps several windows from moving the same group at once. true if acquired.
 * An abandoned lock (left when a window closed during a move) is removed once and acquisition is retried.
 */
export async function acquireLock(file: string): Promise<boolean> {
    await mkdir(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const handle = await open(file, 'wx');
            await handle.writeFile(`${process.pid}\n`);
            await handle.close();
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== ALREADY_EXISTS) {
                throw err;
            }
            const info = await stat(file).catch(() => undefined);
            if (info && Date.now() - info.mtimeMs < LOCK_STALE_MS) {
                return false;
            }
            await unlink(file).catch(() => undefined);
        }
    }
    return false;
}

export async function releaseLock(file: string): Promise<void> {
    await unlink(file).catch(() => undefined);
}

/** Reads the completion record of finished moves. Empty list if absent. */
export async function readFinished(file: string): Promise<FinishedMigration[]> {
    return parseFinishedMigrations((await readTextFile(file)) ?? '');
}

export async function writeFinished(file: string, finished: FinishedMigration[]): Promise<void> {
    await writeJsonFile(file, { version: FINISHED_LIST_VERSION, finished });
}

/** Reads a remote file. undefined if absent. Other errors are thrown. */
export async function readRemoteFile(uri: vscode.Uri): Promise<Uint8Array | undefined> {
    try {
        return await vscode.workspace.fs.readFile(uri);
    } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === FILE_NOT_FOUND) {
            return undefined;
        }
        throw err;
    }
}

/**
 * Creates a remote file. Writes under a temp name and then renames, so an incomplete file never remains under the real name even if it stops midway.
 * If a file of the same name appeared in the meantime, it is not overwritten and false is returned.
 */
export async function createRemoteFile(uri: vscode.Uri, bytes: Uint8Array): Promise<boolean> {
    const temp = uri.with({ path: `${uri.path}${UPLOAD_SUFFIX}` });
    await vscode.workspace.fs.createDirectory(uri.with({ path: path.posix.dirname(uri.path) }));
    await vscode.workspace.fs.writeFile(temp, bytes);
    try {
        await vscode.workspace.fs.rename(temp, uri, { overwrite: false });
        return true;
    } catch (err) {
        await vscode.workspace.fs.delete(temp).then(undefined, () => undefined);
        if (err instanceof vscode.FileSystemError && err.code === FILE_EXISTS) {
            return false;
        }
        throw err;
    }
}
