/**
 * Logic for Claude Code conversation history migration. Built only from pure functions so it can be tested without vscode.
 *
 * The local CLI keeps conversation history in `<config directory>/projects/<working folder slug>/`. The working folder under the old approach was a shadow, so
 * for the remote CLI to find the same conversations they must move to the slug folder of the remote working folder, and the cwd values inside the records must be replaced with the remote path.
 */

import { posix } from 'node:path';

import type { MigrationFile } from '../../core/migration/model';
import { closingQuote, toBuffer } from '../../core/migration/service';
import type { LegacySession } from '../../legacy/model';

import type { LocalConversations } from './model';

/** Name of the conversation history folder inside the CLI config directory. */
export const PROJECTS_DIR = 'projects';
/** Name of the config directory under home that the CLI uses when there is no environment variable. */
export const DEFAULT_CONFIG_DIR_NAME = '.claude';
/** Maximum length the CLI uses for a conversation history folder name. Longer names are truncated and a path hash is appended (confirmed with CLI 2.1.352). */
export const PROJECT_DIR_NAME_MAX_LENGTH = 200;
/** Extension of a conversation record file. Each `<session id>.jsonl` directly under the history folder is one conversation. */
export const TRANSCRIPT_EXTENSION = '.jsonl';

/** End of an old shadow conversation history folder name. The shadow path is `.../shadows/<16 hex digits>`, so the slug ends like this. */
const LEGACY_SHADOW_SUFFIX = /-shadows-([0-9a-f]{16})$/;
/** Path starting with a Windows drive letter. VS Code may record it in lowercase and the CLI in uppercase. */
const DRIVE_PATH = /^([a-zA-Z]):/;
/** Multiplier and radix of the path hash (Java string hash). Must match the CLI's slug for long paths. */
const PATH_HASH_MULTIPLIER = 31;
const PATH_HASH_RADIX = 36;
const UTF8 = 'utf8';
const RELATIVE_SEPARATOR = '/';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Start of a cwd value in a record. The CLI records with JSON.stringify, so there is no space after the colon. */
const CWD_PREFIX = Buffer.from('"cwd":"', UTF8);

/** The part of path operations this module uses. Pass path.win32 or path.posix depending on the local OS. */
export interface PathApi {
    isAbsolute(value: string): boolean;
    join(...parts: string[]): string;
}

/**
 * Conversation history folder name the CLI builds from the working folder path. Each non-alphanumeric UTF-16 character is replaced with `-`,
 * and if the maximum length is exceeded only the leading part is kept and `-<path hash>` is appended (confirmed by running CLI 2.1.352).
 */
export function projectDirName(projectPath: string): string {
    const sanitized = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
    if (sanitized.length <= PROJECT_DIR_NAME_MAX_LENGTH) {
        return sanitized;
    }
    return `${sanitized.slice(0, PROJECT_DIR_NAME_MAX_LENGTH)}-${pathHash(projectPath)}`;
}

/** Path of the remote CLI conversation history folder. remoteCwd is the working folder resolved to its real path on the remote host. */
export function remoteProjectDir(remoteConfigDir: string, remoteCwd: string): string {
    return posix.join(remoteConfigDir, PROJECTS_DIR, projectDirName(remoteCwd));
}

/**
 * Candidate local conversation history folder names. The recorded shadow path may differ from the real path, so all are checked.
 * For Windows paths both uppercase and lowercase drive letters are included. Duplicates are removed.
 */
export function localProjectDirCandidates(shadowPaths: string[]): string[] {
    return [...new Set(shadowPaths.flatMap(driveCaseVariants).map(projectDirName))];
}

/** If the name is an old shadow conversation history folder name, extracts the shadow name (hash of remote host and path). Otherwise undefined. */
export function legacyShadowKey(dirName: string): string | undefined {
    return LEGACY_SHADOW_SUFFIX.exec(dirName)?.[1];
}

/**
 * Candidate local CLI config directories. In order: CLAUDE_CONFIG_DIR of the official extension setting (claudeCode.environmentVariables), the environment variable, then home.
 * It is unknown which value the old approach ran with, so all are checked. Values that are not absolute paths are dropped.
 */
export function localClaudeConfigDirs(settingValue: string | undefined, envValue: string | undefined, home: string, pathApi: PathApi): string[] {
    const configured = [settingValue, envValue].map((value) => value?.trim()).filter((value): value is string => !!value && pathApi.isAbsolute(value));
    return [...new Set([...configured, pathApi.join(home, DEFAULT_CONFIG_DIR_NAME)])];
}

/** Summarizes one local conversation history folder. Sorts files by relative path and counts conversations, total size and the last modification time. */
export function summarizeConversations(localDir: string, shadowKey: string, session: LegacySession | undefined, files: MigrationFile[]): LocalConversations {
    const sorted = [...files].sort((a, b) => compareText(a.relativePath, b.relativePath));
    const conversationCount = sorted.filter(isConversationTranscript).length;
    const totalBytes = sorted.reduce((sum, file) => sum + file.size, 0);
    const lastModifiedMs = sorted.reduce((latest, file) => Math.max(latest, file.mtimeMs), 0);
    return { localDir, shadowKey, session, files: sorted, conversationCount, totalBytes, lastModifiedMs };
}

/**
 * Finds all cwd values in a record (without duplicates). Values are returned decoded from JSON strings.
 * A newline inside the string means it is not a cwd value, so it is skipped.
 */
export function collectCwdValues(bytes: Uint8Array): string[] {
    const source = toBuffer(bytes);
    const values = new Set<string>();
    for (let at = source.indexOf(CWD_PREFIX); at !== -1; at = source.indexOf(CWD_PREFIX, at + CWD_PREFIX.length)) {
        const open = at + CWD_PREFIX.length - 1;
        const close = closingQuote(source, open + 1);
        if (close === -1) {
            continue;
        }
        try {
            const value: unknown = JSON.parse(source.toString(UTF8, open, close + 1));
            if (typeof value === 'string') {
                values.add(value);
            }
        } catch {
            // Not a JSON string, so not a cwd value.
        }
    }
    return [...values];
}

/**
 * The cwd values to replace. The working folder that created this history folder, that is, the value whose slug equals the folder name, and the old shadow path.
 * The recorded shadow path and the path the CLI actually used may differ in drive letter case or short names, so the slug is used for matching too.
 */
export function cwdValuesToRewrite(values: string[], localDirName: string, shadowPath: string | undefined): string[] {
    return values.filter((value) => value === shadowPath || projectDirName(value) === localDirName);
}

/**
 * Replaces every `"cwd":"<fromCwd>"` in a record with `"cwd":"<toCwd>"`. The CLI records with JSON.stringify, so the value is encoded the same way.
 * UTF-8 never starts a match with an ASCII byte (`"`) in the middle of a character, so replacing byte by byte is exact.
 * Lines are not parsed as JSON and rewritten, so the rest of the content stays byte for byte. If there is nothing to replace, the input is returned as is.
 */
export function rewriteCwd(bytes: Uint8Array, fromCwd: string, toCwd: string): { bytes: Uint8Array; replaced: number } {
    const source = toBuffer(bytes);
    const search = cwdToken(fromCwd);
    const replacement = cwdToken(toCwd);
    const parts: Buffer[] = [];
    let start = 0;
    let replaced = 0;
    for (let at = source.indexOf(search, start); at !== -1; at = source.indexOf(search, start)) {
        parts.push(source.subarray(start, at), replacement);
        start = at + search.length;
        replaced += 1;
    }
    if (replaced === 0) {
        return { bytes, replaced };
    }
    parts.push(source.subarray(start));
    return { bytes: Buffer.concat(parts), replaced };
}

/** Replaces several cwd values in turn. Also returns the total number of replacements. */
export function rewriteCwdValues(bytes: Uint8Array, fromValues: string[], toCwd: string): { bytes: Uint8Array; replaced: number } {
    return fromValues.reduce((result, fromCwd) => {
        const next = rewriteCwd(result.bytes, fromCwd, toCwd);
        return { bytes: next.bytes, replaced: result.replaced + next.replaced };
    }, { bytes, replaced: 0 });
}

/** Path of a file inside the remote conversation history folder. */
export function remoteFilePath(remoteDir: string, relativePath: string): string {
    return posix.join(remoteDir, ...relativePath.split(RELATIVE_SEPARATOR));
}

/**
 * Number of conversations whose last use (modification time) is older than the retention period (days). The remote CLI deletes them the next time it starts.
 * The original modification time is preserved when moving, so the count uses the last use time on the local machine.
 */
export function expiredConversationCount(files: MigrationFile[], retentionDays: number, nowMs: number): number {
    const limit = nowMs - retentionDays * DAY_MS;
    return files.filter((file) => isConversationTranscript(file) && file.mtimeMs < limit).length;
}

function isConversationTranscript(file: MigrationFile): boolean {
    return !file.relativePath.includes(RELATIVE_SEPARATOR) && file.relativePath.endsWith(TRANSCRIPT_EXTENSION);
}

function driveCaseVariants(value: string): string[] {
    const drive = DRIVE_PATH.exec(value)?.[1];
    if (!drive) {
        return [value];
    }
    const rest = value.slice(drive.length);
    return [value, `${drive.toUpperCase()}${rest}`, `${drive.toLowerCase()}${rest}`];
}

function cwdToken(cwd: string): Buffer {
    return Buffer.from(`"cwd":${JSON.stringify(cwd)}`, UTF8);
}

/** Computes the Java string hash as a 32-bit integer and returns its absolute value in base 36. */
function pathHash(value: string): string {
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
        hash = (Math.imul(hash, PATH_HASH_MULTIPLIER) + value.charCodeAt(i)) | 0;
    }
    return Math.abs(hash).toString(PATH_HASH_RADIX);
}

function compareText(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}
