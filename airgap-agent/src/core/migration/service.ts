/**
 * Shared logic for conversation history moves. Used by both the Claude Code and Codex moves. Built only from pure functions so it can be tested without vscode.
 *
 * Move principle: upload to the remote host, read back and confirm identical, and delete from the local machine only if the local file did not change in the meantime.
 * If the remote host has a file of the same name with different content, it is not overwritten and the local file is kept.
 */

import { createHash } from 'node:crypto';
import type { posix } from 'node:path';

import type { BackupAgent, FileOutcome, FinishedMigration, MigrationFile, MigrationResult } from './model';

/** Suffix of the temp file name used while uploading to the remote host. Renamed after the upload completes so an incomplete record is never seen as a conversation even if it stops midway. */
export const UPLOAD_SUFFIX = '.airgap-upload';
/** Format version of the move completion record file. */
export const FINISHED_LIST_VERSION = 1;
/** Length of the move lock file name. Uses the leading part of the group ID hash. */
const LOCK_NAME_LENGTH = 16;
const DIGEST_ALGORITHM = 'sha256';
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
/** Set of path functions equivalent to posix and win32 of node:path. Accepted so tests can pass other OS path rules. */
type PathApi = typeof posix;
/** Characters not allowed in Windows file names, control characters, trailing dots and spaces, and reserved names. All are replaced so the same name is used on macOS and Linux too. */
const UNSAFE_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const NAME_REPLACEMENT = '_';
/** Home folder marker written by the user in the settings. */
const HOME_PREFIX = '~';

/** Hash of the content. Used to compare content read back from the remote host with the uploaded content. Avoids holding two copies of a large history. */
export function contentDigest(bytes: Uint8Array): string {
    return createHash(DIGEST_ALGORITHM).update(bytes).digest('hex');
}

/** Move lock file name built from the group ID (without extension). */
export function lockName(id: string): string {
    return createHash(DIGEST_ALGORITHM).update(id).digest('hex').slice(0, LOCK_NAME_LENGTH);
}

/** Checks that the file did not change after reading. If it changed or disappeared, it is not deleted. */
export function isUnchanged(before: MigrationFile, after: Pick<MigrationFile, 'size' | 'mtimeMs'> | undefined): boolean {
    return after !== undefined && after.size === before.size && after.mtimeMs === before.mtimeMs;
}

/** Whether the result allows deletion from the local machine. Only files confirmed to have identical content on the remote host are deleted. */
export function isSafeToDelete(outcome: FileOutcome): boolean {
    return outcome === 'moved' || outcome === 'present';
}

/** Summarizes the per-file results. */
export function summarizeOutcomes(outcomes: { relativePath: string; outcome: FileOutcome }[]): MigrationResult {
    return {
        moved: outcomes.filter((item) => isSafeToDelete(item.outcome)).length,
        kept: outcomes.filter((item) => item.outcome === 'conflict' || item.outcome === 'changed').map((item) => item.relativePath),
        failed: outcomes.filter((item) => item.outcome === 'failed').map((item) => item.relativePath),
    };
}

/** Whether a group in a finished move has only files intentionally left on the local machine. Such a group is not treated as a pending task again. */
export function isSettled(files: Pick<MigrationFile, 'relativePath'>[], finished: FinishedMigration | undefined): boolean {
    if (!finished || files.length === 0) {
        return false;
    }
    const kept = new Set(finished.kept);
    return files.every((file) => kept.has(file.relativePath));
}

/** Reads the move completion record file. Drops entries of the wrong format. Also reads the `localDir` entry name used up to 0.1.3. */
export function parseFinishedMigrations(text: string): FinishedMigration[] {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return [];
    }
    const finished = (value as { finished?: unknown } | null)?.finished;
    if (!Array.isArray(finished)) {
        return [];
    }
    const list: FinishedMigration[] = [];
    for (const entry of finished) {
        const item = entry as { id?: unknown; localDir?: unknown; finishedAt?: unknown; kept?: unknown } | null;
        const id = item?.id ?? item?.localDir;
        if (typeof id === 'string' && Number.isFinite(item?.finishedAt) && Array.isArray(item?.kept) && item.kept.every((path) => typeof path === 'string')) {
            list.push({ id, finishedAt: item.finishedAt as number, kept: item.kept as string[] });
        }
    }
    return list;
}

/** Adds one entry to the completion record. A record for the same group is replaced. */
export function recordFinished(list: FinishedMigration[], entry: FinishedMigration): FinishedMigration[] {
    return [...list.filter((item) => item.id !== entry.id), entry];
}

/** Views a Uint8Array as a Buffer without copying. */
export function toBuffer(bytes: Uint8Array): Buffer {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Finds the closing quote position after the opening quote of a JSON string (from). The character after a backslash is skipped.
 * Strings in a JSONL record do not span lines, so -1 if the line ends.
 */
export function closingQuote(source: Buffer, from: number): number {
    for (let index = from; index < source.length; index += 1) {
        const byte = source[index];
        if (byte === BACKSLASH) {
            index += 1;
            continue;
        }
        if (byte === QUOTE) {
            return index;
        }
        if (byte === NEWLINE) {
            return -1;
        }
    }
    return -1;
}

/** Converts one file or folder name so it is usable on any OS. Empty names, `.` and `..` are also replaced. */
export function safeNameSegment(name: string): string {
    let safe = name.replace(UNSAFE_NAME_CHARS, NAME_REPLACEMENT).replace(TRAILING_DOTS_AND_SPACES, NAME_REPLACEMENT);
    if (safe === '' || safe === '.' || safe === '..') {
        safe = NAME_REPLACEMENT;
    }
    return RESERVED_NAME.test(safe) ? `${safe}${NAME_REPLACEMENT}` : safe;
}

/** Folder path segments for a group's copy inside the backup folder. `<host>/<remote path segments...>/<agent>`. */
export function backupSegments(host: string, remotePath: string, agent: BackupAgent): string[] {
    const parts = remotePath.split('/').filter((part) => part.length > 0).map(safeNameSegment);
    return [safeNameSegment(host), ...parts, agent];
}

/** Name to use when a different copy with the same name exists. `a.jsonl` becomes `a.1.jsonl`. */
export function numberedFileName(name: string, number: number, pathApi: PathApi): string {
    const extension = pathApi.extname(name);
    return `${name.slice(0, name.length - extension.length)}.${number}${extension}`;
}

/**
 * Converts the backup folder value in the settings to an absolute path on the local machine. undefined if empty.
 * If it starts with `~`, it is resolved against the home folder. If it is not an absolute path, it is not used and undefined is returned.
 */
export function resolveBackupFolder(value: unknown, home: string, pathApi: PathApi): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
        return undefined;
    }
    if (trimmed === HOME_PREFIX || trimmed.startsWith(`${HOME_PREFIX}/`) || trimmed.startsWith(`${HOME_PREFIX}\\`)) {
        return pathApi.join(home, trimmed.slice(HOME_PREFIX.length));
    }
    return pathApi.isAbsolute(trimmed) ? pathApi.normalize(trimmed) : undefined;
}
