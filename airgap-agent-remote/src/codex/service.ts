/**
 * Remote Codex location lookup and index refresh logic. Built only from pure functions so it can be tested without vscode.
 *
 * The Codex home is decided by the same rules as the official Codex extension (openai.chatgpt 26.1215) running on the remote host:
 * `CODEX_HOME` in the extension host environment -> (for a remote window that is not WSL) `CODEX_HOME`/`HOME` of the login shell -> `~/.codex`.
 * The remote host is assumed to be Linux or macOS only, so paths are handled as POSIX.
 */

import { posix } from 'node:path';

import type { CodexIndexRequest, CodexIndexThread } from 'airgap-agent-common/codex';

/** Environment variable that overrides the Codex home. */
export const CODEX_HOME_ENV = 'CODEX_HOME';
/** Name of the Codex home under the home directory when the environment variable is not set. */
export const DEFAULT_CODEX_DIR_NAME = '.codex';
/** Remote kinds for which the official extension does not check the login shell. */
const LOCAL_LIKE_REMOTE = 'wsl';
/** Shells for which the official extension skips the login shell check (shells that cannot take `-l -i -c` and printf as is). */
const UNSUPPORTED_SHELLS = ['csh', 'tcsh', 'fish', 'nu', 'xonsh', 'pwsh', 'powershell', 'cmd', 'cmd.exe', 'powershell.exe', 'pwsh.exe'];
/** Markers used to find values in the login shell output. Same values as the official extension. */
export const HOME_PROBE_START = '__CODEX_VSCODE_REMOTE_CODEX_HOME_START__';
export const HOME_PROBE_END = '__CODEX_VSCODE_REMOTE_CODEX_HOME_END__';
/** Folder inside the Codex home that holds conversation files. */
export const SESSION_DIRS = ['sessions', 'archived_sessions'];
const ROLLOUT_NAME = /^rollout-[^/]*\.jsonl(?:\.zst)?$/;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPRESSED_SUFFIX = '.zst';
const PARENT_SEGMENT = '..';

/** Result of the login shell check. */
export interface ShellHomeProbe {
    /** `CODEX_HOME` of the shell. Empty string if not set. */
    codexHome: string;
    /** `HOME` of the shell. */
    home: string;
}

/** Whether the Codex home must be checked through the login shell, like the official extension. Not checked if the environment variable is set. */
export function shouldProbeShell(envCodexHome: string | undefined, remoteName: string | undefined, shell: string | undefined): boolean {
    if ((envCodexHome ?? '').length > 0 || remoteName === undefined || remoteName === LOCAL_LIKE_REMOTE) {
        return false;
    }
    return !!shell && !UNSUPPORTED_SHELLS.includes(posix.basename(shell));
}

/** Command run in the login shell. Prints `CODEX_HOME` and `HOME`, one per line, between the markers. */
export function homeProbeCommand(): string {
    return ["printf '\\n%s\\n%s\\n%s\\n%s\\n'", shellQuote(HOME_PROBE_START), '"${CODEX_HOME:-}"', '"$HOME"', shellQuote(HOME_PROBE_END)].join(' ');
}

/** Reads the values from the login shell output. Returns undefined if the markers are missing or the shape differs. */
export function parseHomeProbe(stdout: string): ShellHomeProbe | undefined {
    const lines = stdout.split(/\r?\n/);
    const start = lines.lastIndexOf(HOME_PROBE_START);
    if (start === -1 || lines[start + 3] !== HOME_PROBE_END) {
        return undefined;
    }
    return { codexHome: lines[start + 1], home: lines[start + 2] };
}

/**
 * Codex home to use when the shell `HOME` differs from the extension host home. undefined (default location) if they are the same.
 * Like the official extension, it is `<real path of shell HOME>/.codex` if the real path differs, or `<shell HOME>/.codex` if the real path cannot be resolved.
 * `realpath` resolves the real path and throws on failure.
 */
export function codexHomeFromShellHome(shellHome: string, hostHome: string, realpath: (value: string) => string): string | undefined {
    const parentInHost = hostHome.split('/').includes(PARENT_SEGMENT);
    if (!shellHome || (shellHome === hostHome && !parentInHost)) {
        return undefined;
    }
    let real: string;
    try {
        real = realpath(shellHome);
        if (shellHome !== hostHome && real !== realpath(hostHome)) {
            return posix.join(real, DEFAULT_CODEX_DIR_NAME);
        }
    } catch {
        return `${shellHome}/${DEFAULT_CODEX_DIR_NAME}`;
    }
    if (!parentInHost || posix.resolve(hostHome) === real) {
        return undefined;
    }
    return posix.join(real, DEFAULT_CODEX_DIR_NAME);
}

/**
 * Remote Codex home. The environment variable if set; the value from the shell `CODEX_HOME` or shell `HOME` if the login shell was checked; otherwise `~/.codex`.
 * If the shell was checked and neither exists, the environment variable is ignored and the default location is used, like the official extension.
 */
export function resolveCodexHome(envCodexHome: string | undefined, probe: ShellHomeProbe | undefined, hostHome: string, realpath: (value: string) => string): string {
    if (envCodexHome) {
        return envCodexHome;
    }
    const fromShell = probe ? probe.codexHome || codexHomeFromShellHome(probe.home, hostHome, realpath) : undefined;
    return fromShell ?? posix.join(hostHome, DEFAULT_CODEX_DIR_NAME);
}

/** Whether the path is a conversation file path relative to the Codex home. Only rollout files under `sessions/` and `archived_sessions/` are accepted. */
export function isRolloutPath(relativePath: string): boolean {
    const segments = relativePath.split('/');
    return segments.length >= 2 && SESSION_DIRS.includes(segments[0]) && !segments.some((segment) => segment === '' || segment === '.' || segment === PARENT_SEGMENT) && ROLLOUT_NAME.test(segments[segments.length - 1]);
}

function isIndexThread(value: unknown): value is CodexIndexThread {
    const item = value as CodexIndexThread | null;
    return typeof item === 'object' && item !== null && typeof item.threadId === 'string' && THREAD_ID.test(item.threadId) && typeof item.relativePath === 'string' && isRolloutPath(item.relativePath) && Number.isFinite(item.mtimeMs) && (item.name === undefined || typeof item.name === 'string');
}

/** Validates an index refresh request. Returns undefined if any entry has a different format. */
export function parseIndexRequest(raw: unknown): CodexIndexRequest | undefined {
    const threads = (raw as { threads?: unknown } | null)?.threads;
    if (!Array.isArray(threads) || !threads.every(isIndexThread)) {
        return undefined;
    }
    return { threads: threads.map((thread) => ({ threadId: thread.threadId, relativePath: thread.relativePath, mtimeMs: thread.mtimeMs, ...(thread.name ? { name: thread.name } : {}) })) };
}

/** Absolute remote path of a conversation file. */
export function rolloutPath(codexHome: string, relativePath: string): string {
    return posix.join(codexHome, ...relativePath.split('/'));
}

/**
 * Whether the conversation file Codex read is the file that was moved. The index records compressed files as `.jsonl` too, and if the Codex home is a link the leading part can differ,
 * so this checks whether the path ends with the relative path after stripping `.zst`.
 */
export function isSameRollout(readPath: string | undefined, relativePath: string): boolean {
    if (!readPath) {
        return false;
    }
    return withoutCompression(readPath.replace(/\\/g, '/')).endsWith(`/${withoutCompression(relativePath)}`);
}

/** Splits into chunks of the requested size. `includedThreadIds` of `thread/list` takes up to 100 at a time. */
export function chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let at = 0; at < items.length; at += size) {
        chunks.push(items.slice(at, at + size));
    }
    return chunks;
}

function withoutCompression(value: string): string {
    return value.endsWith(COMPRESSED_SUFFIX) ? value.slice(0, -COMPRESSED_SUFFIX.length) : value;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}
