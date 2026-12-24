/**
 * Remote Claude Code location lookup logic. Built only from pure functions so it can be tested without vscode.
 *
 * The official extension running on the remote host adds `claudeCode.environmentVariables` to the CLI environment, so the CLI config directory is decided in this order:
 * `CLAUDE_CONFIG_DIR` in that setting, `CLAUDE_CONFIG_DIR` in the remote extension host environment, `~/.claude`.
 * The remote host is assumed to be Linux or macOS only, so paths are handled as POSIX.
 */

import { posix } from 'node:path';

import type { ClaudeLocationRequest, ClaudeRetention, ClaudeRetentionSource, ModifiedTime, SetModifiedTimesRequest } from 'airgap-agent-common/claude-code';

/** Environment variable that overrides the CLI config directory. */
export const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
/** Name of the config directory under the home directory that the CLI uses when the environment variable is not set. */
export const DEFAULT_CONFIG_DIR_NAME = '.claude';
/** Name of the conversation history folder inside the config directory. */
export const PROJECTS_DIR = 'projects';

/** Retention period setting key, and the value the CLI uses when the setting is missing (verified with CLI 2.1.353). The CLI does not accept values below 1. */
export const CLEANUP_PERIOD_KEY = 'cleanupPeriodDays';
export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
const MIN_CLEANUP_PERIOD_DAYS = 1;
/** User and project settings file name and the project settings folder. */
export const SETTINGS_FILE = 'settings.json';
export const LOCAL_SETTINGS_FILE = 'settings.local.json';
export const PROJECT_SETTINGS_DIR = '.claude';
/** Managed policy file and the additional policy folder (merged in lexical order, later files override earlier ones). */
export const MANAGED_SETTINGS_FILE = 'managed-settings.json';
export const MANAGED_DROP_IN_DIR = 'managed-settings.d';
const JSON_EXTENSION = '.json';
/** Managed policy folder per remote OS. These paths are embedded in the CLI executable. The remote host is assumed to be Linux or macOS only. */
const MANAGED_SETTINGS_DIRS: Readonly<Record<string, string>> = {
    linux: '/etc/claude-code',
    darwin: '/Library/Application Support/ClaudeCode',
};

/** One settings file to check for the retention period. */
export interface RetentionCandidate {
    source: ClaudeRetentionSource;
    file: string;
}

/** Managed policy folder of the remote OS. undefined for an unsupported OS. */
export function managedSettingsDir(platform: string): string | undefined {
    return MANAGED_SETTINGS_DIRS[platform];
}

/**
 * Lists the settings files to check for the retention period, from highest to lowest priority.
 * `dropIns` are the file names in the additional managed policy folder. Later files in lexical order override earlier ones, so they are checked in reverse.
 */
export function retentionCandidates(configDir: string, projectPath: string, managedDir: string | undefined, dropIns: string[]): RetentionCandidate[] {
    const candidates: RetentionCandidate[] = [];
    if (managedDir) {
        const files = dropIns.filter((name) => name.endsWith(JSON_EXTENSION)).sort().reverse();
        candidates.push(...files.map((name) => ({ source: 'managed' as const, file: posix.join(managedDir, MANAGED_DROP_IN_DIR, name) })));
        candidates.push({ source: 'managed', file: posix.join(managedDir, MANAGED_SETTINGS_FILE) });
    }
    candidates.push({ source: 'local', file: posix.join(projectPath, PROJECT_SETTINGS_DIR, LOCAL_SETTINGS_FILE) });
    candidates.push({ source: 'project', file: posix.join(projectPath, PROJECT_SETTINGS_DIR, SETTINGS_FILE) });
    candidates.push({ source: 'user', file: posix.join(configDir, SETTINGS_FILE) });
    return candidates;
}

/** Reads the retention period from settings file content. undefined if missing or a value the CLI does not accept. */
export function cleanupPeriodOf(text: string): number | undefined {
    let value: unknown;
    try {
        value = (JSON.parse(text) as Record<string, unknown> | null)?.[CLEANUP_PERIOD_KEY];
    } catch {
        return undefined;
    }
    return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CLEANUP_PERIOD_DAYS ? value : undefined;
}

/** Decides the actual retention period from candidates in priority order and their content (undefined for files that could not be read). */
export function resolveRetention(candidates: RetentionCandidate[], texts: (string | undefined)[], configDir: string): ClaudeRetention {
    const userSettingsFile = posix.join(configDir, SETTINGS_FILE);
    for (let index = 0; index < candidates.length; index++) {
        const text = texts[index];
        const days = text === undefined ? undefined : cleanupPeriodOf(text);
        if (days !== undefined) {
            return { days, source: candidates[index].source, file: candidates[index].file, userSettingsFile };
        }
    }
    return { days: DEFAULT_CLEANUP_PERIOD_DAYS, source: 'default', userSettingsFile };
}

function absolutePath(value: unknown): string | undefined {
    return typeof value === 'string' && posix.isAbsolute(value.trim()) ? posix.normalize(value.trim()) : undefined;
}

/** Finds `CLAUDE_CONFIG_DIR` in the `claudeCode.environmentVariables` setting value. undefined if the shape differs or it is not an absolute path. */
function configDirFromSetting(variables: unknown): string | undefined {
    if (!Array.isArray(variables)) {
        return undefined;
    }
    const entry = variables.find((item) => (item as { name?: unknown } | null)?.name === CLAUDE_CONFIG_ENV) as { value?: unknown } | undefined;
    return absolutePath(entry?.value);
}

/** Remote CLI config directory. Decided in this order: official extension setting, environment variable, home. Values that are local paths (such as Windows paths) are not used. */
export function resolveClaudeConfigDir(settingVariables: unknown, envValue: string | undefined, home: string): string {
    return configDirFromSetting(settingVariables) ?? absolutePath(envValue) ?? posix.join(home, DEFAULT_CONFIG_DIR_NAME);
}

/** Conversation history folder (`<config directory>/projects`). */
export function projectsDir(configDir: string): string {
    return posix.join(configDir, PROJECTS_DIR);
}

/** Checks whether `child` is under `dir` (the same path is excluded). Paths that escape with `..` are not treated as below. */
export function isInsideDir(child: string, dir: string): boolean {
    const relative = posix.relative(dir, posix.normalize(child));
    return relative !== '' && !relative.startsWith('..') && !posix.isAbsolute(relative);
}

/** Validates a location lookup request. undefined if the shape differs. */
export function parseLocationRequest(raw: unknown): ClaudeLocationRequest | undefined {
    const projectPath = absolutePath((raw as { projectPath?: unknown } | null)?.projectPath);
    return projectPath ? { projectPath } : undefined;
}

function isModifiedTime(value: unknown): value is ModifiedTime {
    const item = value as ModifiedTime | null;
    return typeof item === 'object' && item !== null && typeof item.path === 'string' && posix.isAbsolute(item.path) && Number.isFinite(item.mtimeMs);
}

/** Validates a modification time request. undefined if any entry has a different shape. */
export function parseSetTimesRequest(raw: unknown): SetModifiedTimesRequest | undefined {
    const files = (raw as { files?: unknown } | null)?.files;
    if (!Array.isArray(files) || !files.every(isModifiedTime)) {
        return undefined;
    }
    return { files: files.map((file) => ({ path: posix.normalize(file.path), mtimeMs: file.mtimeMs })) };
}
