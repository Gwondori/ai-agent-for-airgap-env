/**
 * Logic for Codex conversation history migration. Built only from pure functions so it can be tested without vscode.
 *
 * Local Codex keeps conversations in `<Codex home>/sessions/<year>/<month>/<day>/rollout-<time>-<conversation ID>.jsonl`, and compresses old ones with zstd (`.jsonl.zst`).
 * Archived conversations are in `<Codex home>/archived_sessions/`. If they are moved to the same relative path in the remote Codex home, the remote Codex reads them as the same conversations.
 *
 * Old Airlock conversations on macOS and Linux already have the remote path as the working folder (cwd), so they are moved byte for byte. Old Airlock conversations on Windows
 * contain the shadow path (`C:\...\shadows\<shadow name>`) in cwd and similar fields because the local CLI does not accept POSIX paths, so those path values are replaced with the remote path when moving.
 */

import { posix } from 'node:path';

import { CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';

import type { MigrationFile } from '../../core/migration/model';
import { closingQuote, toBuffer } from '../../core/migration/service';
import type { LegacySession } from '../../legacy/model';

import type { CodexConversations, CodexThread, InstalledCodexExtension, RolloutHeader } from './model';

/** Name of the Codex home under the user home, used by Codex when there is no environment variable. */
export const DEFAULT_CODEX_DIR_NAME = '.codex';
/** Folders inside the Codex home that hold conversation files (non-archived conversations, archived conversations). */
export const SESSION_DIRS = ['sessions', 'archived_sessions'];
/** Conversation name list file. Each line is `{"id","thread_name","updated_at"}`. */
export const SESSION_INDEX_FILE = 'session_index.jsonl';
/** Suffix of a conversation file compressed with zstd. */
export const COMPRESSED_SUFFIX = '.zst';

/** Leading part of the official Codex extension folder name in the extensions install folder. The version and platform follow. */
const CODEX_EXTENSION_DIR_PREFIX = `${CODEX_EXTENSION_ID}-`;
const VERSION_SEPARATOR = '.';
const VERSION_NUMBER = /^\d+/;

const ROLLOUT_FILE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
/** Remote environment ID that old Airlock registered with Codex. The 16 hex digits after it are the shadow name (environmentIdFor in the old code). */
const LEGACY_ENVIRONMENT_ID = /^airlock-([0-9a-f]{16})$/;
const SESSION_META = 'session_meta';
const WORLD_STATE = 'world_state';
/** Windows path (starts with a drive letter or a backslash). */
const WINDOWS_PATH = /^(?:[A-Za-z]:|\\)/;
const BACKSLASHES = /\\/g;
const RELATIVE_SEPARATOR = '/';
const GROUP_ID_PREFIX = 'codex';
const UTF8 = 'utf8';
const NEWLINE = 0x0a;
const QUOTE = 0x22;

/** The part of path operations this module uses. Pass path.win32 or path.posix depending on the local OS. */
export interface PathApi {
    isAbsolute(value: string): boolean;
    join(...parts: string[]): string;
}

/** Candidate local Codex homes: the environment variable CODEX_HOME and ~/.codex. It is unknown which one the old approach ran with, so all are checked. */
export function localCodexHomes(envValue: string | undefined, home: string, pathApi: PathApi): string[] {
    const configured = envValue?.trim();
    return [...new Set([...(configured && pathApi.isAbsolute(configured) ? [configured] : []), pathApi.join(home, DEFAULT_CODEX_DIR_NAME)])];
}

/** Whether it is a conversation file name. */
export function isRolloutFileName(name: string): boolean {
    return ROLLOUT_FILE.test(name);
}

/** Conversation ID in a conversation file name. undefined if it is not a conversation file. */
export function threadIdFromFileName(name: string): string | undefined {
    return ROLLOUT_FILE.exec(name)?.[1]?.toLowerCase();
}

/** Whether it is a conversation file compressed with zstd. */
export function isCompressed(relativePath: string): boolean {
    return relativePath.endsWith(COMPRESSED_SUFFIX);
}

/** Name without compression. Used when uploading a decompressed file. */
export function uncompressedName(relativePath: string): string {
    return isCompressed(relativePath) ? relativePath.slice(0, -COMPRESSED_SUFFIX.length) : relativePath;
}

/** File names the remote host treats as the same conversation (compressed and not compressed). When the remote Codex resumes it decompresses and rewrites the file. */
export function rolloutVariants(relativePath: string): string[] {
    const plain = uncompressedName(relativePath);
    return [plain, `${plain}${COMPRESSED_SUFFIX}`];
}

/**
 * Reads one line of the conversation file header and adds it to the result. Finds the conversation ID in session_meta and the old Airlock remote environment in the first world_state.
 * Finishes once the first world_state is read. Lines that are not JSON are skipped.
 */
export function scanHeaderLine(line: string, header: RolloutHeader): RolloutHeader {
    if (header.done || (!line.includes(SESSION_META) && !line.includes(WORLD_STATE))) {
        return header;
    }
    let record: { type?: unknown; payload?: { id?: unknown; state?: { environments?: { environments?: unknown } } } };
    try {
        record = JSON.parse(line);
    } catch {
        return header;
    }
    if (record.type === SESSION_META) {
        return { ...header, threadId: typeof record.payload?.id === 'string' ? record.payload.id : header.threadId };
    }
    if (record.type !== WORLD_STATE) {
        return header;
    }
    const environments = record.payload?.state?.environments?.environments;
    const ids = environments && typeof environments === 'object' ? Object.keys(environments) : [];
    const shadowKey = ids.map((id) => LEGACY_ENVIRONMENT_ID.exec(id)?.[1]).find((key) => key !== undefined);
    return { ...header, shadowKey, done: true };
}

/** Reads the conversation name list. For the same conversation the last line is the latest. An empty name is treated as no name. */
export function parseThreadNames(text: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const line of text.split('\n')) {
        let entry: { id?: unknown; thread_name?: unknown };
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (typeof entry?.id !== 'string') {
            continue;
        }
        if (typeof entry.thread_name === 'string' && entry.thread_name.trim()) {
            names.set(entry.id, entry.thread_name);
        } else {
            names.delete(entry.id);
        }
    }
    return names;
}

/** Group ID. Conversations of the same remote folder are moved separately if the local Codex home differs. */
export function codexGroupId(codexHome: string, shadowKey: string): string {
    return `${GROUP_ID_PREFIX}:${shadowKey}:${codexHome}`;
}

/** Groups the found conversations by local Codex home and shadow name. Conversations are sorted by relative path. */
export function groupThreads(found: { codexHome: string; shadowKey: string; thread: CodexThread }[], sessions: LegacySession[]): CodexConversations[] {
    const sessionByKey = new Map(sessions.map((session) => [session.dirName, session]));
    const groups = new Map<string, CodexConversations>();
    for (const { codexHome, shadowKey, thread } of found) {
        const id = codexGroupId(codexHome, shadowKey);
        let group = groups.get(id);
        if (!group) {
            group = { id, codexHome, shadowKey, session: sessionByKey.get(shadowKey), threads: [], totalBytes: 0, lastModifiedMs: 0 };
            groups.set(id, group);
        }
        group.threads.push(thread);
        group.totalBytes += thread.file.size;
        group.lastModifiedMs = Math.max(group.lastModifiedMs, thread.file.mtimeMs);
    }
    for (const group of groups.values()) {
        group.threads.sort((a, b) => compareText(a.file.relativePath, b.file.relativePath));
    }
    return [...groups.values()];
}

/**
 * If the value is the old shadow path or a path under it, returns it converted to the remote path. Otherwise undefined.
 * The leading part of the shadow path may differ in short names (`WINS_G~1`) or drive letter case, so every absolute path ending in `.../shadows/<shadow name>` is accepted.
 * For the rest of a Windows path, backslashes are replaced with `/`.
 */
export function shadowPathToRemote(value: string, shadowKey: string, remotePath: string): string | undefined {
    const match = shadowPrefix(shadowKey).exec(value);
    if (!match) {
        return undefined;
    }
    let rest = value.slice(match[0].length);
    if (WINDOWS_PATH.test(value)) {
        rest = rest.replace(BACKSLASHES, RELATIVE_SEPARATOR);
    }
    return rest ? posix.join(remotePath, rest) : remotePath;
}

/**
 * Replaces JSON string values in a record that start with the old shadow path with the remote path. Paths mixed into other strings (commands, output) are not replaced.
 * Only lines containing the shadow name are scanned string by string, and the other bytes are left as they are. If there is nothing to replace, the input is returned as is.
 */
export function rewriteShadowPaths(bytes: Uint8Array, shadowKey: string, remotePath: string): { bytes: Uint8Array; replaced: number } {
    const source = toBuffer(bytes);
    const key = Buffer.from(shadowKey, UTF8);
    const parts: Buffer[] = [];
    let start = 0;
    let replaced = 0;
    // keyAt is the position of the next shadow name that has not been passed yet. It only moves forward, so the whole content is scanned once.
    let keyAt = source.indexOf(key);
    while (keyAt !== -1) {
        const lineStart = source.lastIndexOf(NEWLINE, keyAt) + 1;
        const newline = source.indexOf(NEWLINE, keyAt);
        const lineEnd = newline === -1 ? source.length : newline;
        for (let index = lineStart; index < lineEnd && keyAt !== -1 && keyAt < lineEnd; index += 1) {
            if (source[index] !== QUOTE) {
                continue;
            }
            const close = closingQuote(source, index + 1);
            if (close === -1) {
                break;
            }
            while (keyAt !== -1 && keyAt <= index) {
                keyAt = source.indexOf(key, keyAt + 1);
            }
            if (keyAt !== -1 && keyAt < close) {
                const next = rewrittenLiteral(source.toString(UTF8, index, close + 1), shadowKey, remotePath);
                if (next !== undefined) {
                    parts.push(source.subarray(start, index), Buffer.from(next, UTF8));
                    start = close + 1;
                    replaced += 1;
                }
            }
            index = close;
        }
        if (keyAt !== -1 && keyAt < lineEnd) {
            keyAt = lineEnd < source.length ? source.indexOf(key, lineEnd) : -1;
        }
    }
    if (replaced === 0) {
        return { bytes, replaced };
    }
    parts.push(source.subarray(start));
    return { bytes: Buffer.concat(parts), replaced };
}

/** Path of a file inside the remote Codex home. */
export function remoteRolloutPath(remoteCodexHome: string, relativePath: string): string {
    return posix.join(remoteCodexHome, ...relativePath.split(RELATIVE_SEPARATOR));
}

/** A conversation seen as a MigrationFile list. Used to compare with the completion record. */
export function threadFiles(conversations: CodexConversations): MigrationFile[] {
    return conversations.threads.map((thread) => thread.file);
}

function rewrittenLiteral(literal: string, shadowKey: string, remotePath: string): string | undefined {
    let value: unknown;
    try {
        value = JSON.parse(literal);
    } catch {
        return undefined;
    }
    const next = typeof value === 'string' ? shadowPathToRemote(value, shadowKey, remotePath) : undefined;
    return next === undefined ? undefined : JSON.stringify(next);
}

/** Value starting with `<leading absolute path>/shadows/<shadow name>`. Both `/` and `\` are separators, and matching is case-insensitive. */
function shadowPrefix(shadowKey: string): RegExp {
    return new RegExp(`^(?:[A-Za-z]:)?[\\\\/][^\\r\\n]*?[\\\\/]shadows[\\\\/]${shadowKey}(?=$|[\\\\/])`, 'i');
}

function compareText(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}

/** Whether a folder in the extensions install folder may belong to the official Codex extension (`openai.chatgpt-<version>[-<platform>]`). Case-insensitive. */
export function isCodexExtensionDirName(name: string): boolean {
    return name.toLowerCase().startsWith(CODEX_EXTENSION_DIR_PREFIX);
}

/** Names of extension folders VS Code marked for deletion (`.obsolete` in the extensions install folder, `{"<folder name>": true}`). Empty set if unreadable. */
export function parseObsolete(text: string | undefined): Set<string> {
    if (!text) {
        return new Set();
    }
    try {
        const value = JSON.parse(text) as unknown;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return new Set();
        }
        return new Set(Object.entries(value).filter(([, marked]) => marked === true).map(([name]) => name));
    } catch {
        return new Set();
    }
}

/** Compares dot-separated versions numerically. Ignores a non-numeric tail of each part (such as `-preview`) and treats a missing part as 0. */
export function compareVersions(a: string, b: string): number {
    const left = a.split(VERSION_SEPARATOR);
    const right = b.split(VERSION_SEPARATOR);
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        const diff = versionPart(left[index]) - versionPart(right[index]);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

function versionPart(part: string | undefined): number {
    const digits = part?.match(VERSION_NUMBER)?.[0];
    return digits ? Number(digits) : 0;
}

/** Picks the official Codex extension to use among the installed ones. Excludes folders VS Code marked for deletion and chooses the highest version. */
export function pickCodexExtension(found: InstalledCodexExtension[], obsolete: ReadonlySet<string>): InstalledCodexExtension | undefined {
    return found.filter((item) => !obsolete.has(item.dirName)).sort((a, b) => compareVersions(b.version, a.version))[0];
}
