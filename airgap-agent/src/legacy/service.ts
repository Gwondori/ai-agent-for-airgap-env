/**
 * Logic for detecting and cleaning up old Airlock. Built only from pure functions so it can be tested without vscode or the file system.
 *
 * What old Airlock leaves behind:
 * - The extensions `local.airlock` (local) and `local.airlock-remote` (remote). The old extension resets the settings below every time a window opens and switches remote windows to the old approach.
 * - Official extension user settings: claudeCode.claudeProcessWrapper → airlock-wrapper, chatgpt.cliExecutable → airlock-codex-wrapper,
 *   and the AIRLOCK_* entries of claudeCode.environmentVariables. They are local paths, so the official extension running on the remote host fails to start (confirmed in the remote log).
 * - wrapper executables and logs: `<local data>/airlock/{bin,logs}` or `<airlock.storageRoot>/{bin,logs}`.
 * - Storage `globalStorage/local.airlock/`: shadow folders and session metadata. VS Code deletes it when the old extension is removed.
 */

import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';

import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';

import { REMOTE_SCHEME } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import type { SettingsEdit } from '../core/settings/service';

import type { AgentSettings, EnvironmentVariable, ExtensionEntry, LegacyExtension, LegacySession, SettingsCleanup } from './model';

/** Old extension name (without the publisher). Looked up by name so that installs under a different publisher (for example an experimental publisher) are also found. */
export const LEGACY_EXTENSION_NAME = 'airlock';
/** Default ID of the old extension. Used to find the storage location when the old extension is already removed and not in the list. */
export const LEGACY_DEFAULT_EXTENSION_ID = 'local.airlock';
/** Executable name of the old Claude Code wrapper (without extension). */
export const LEGACY_CLAUDE_WRAPPER_STEM = 'airlock-wrapper';
/** Executable name of the old Codex wrapper (without extension). */
export const LEGACY_CODEX_WRAPPER_STEM = 'airlock-codex-wrapper';
/** Official extension settings that old Airlock changed, as keys of the user settings file. */
export const CLAUDE_WRAPPER_SETTING = 'claudeCode.claudeProcessWrapper';
export const CLAUDE_ENVIRONMENT_SETTING = 'claudeCode.environmentVariables';
export const CODEX_EXECUTABLE_SETTING = 'chatgpt.cliExecutable';
export const AGENT_SETTINGS: readonly string[] = [CLAUDE_WRAPPER_SETTING, CLAUDE_ENVIRONMENT_SETTING, CODEX_EXECUTABLE_SETTING];
/** claudeCode.environmentVariables entries that only the old wrapper read. */
export const LEGACY_ENVIRONMENT_NAMES: readonly string[] = ['AIRLOCK_CLI_PATH', 'AIRLOCK_LOG_DIR', 'AIRLOCK_LOG_LEVEL'];

/** Command of the old extension, checked so that another extension with the same name is not mistaken for it. */
const LEGACY_SIGNATURE_COMMAND = 'airlock.attach';
/** Environment variable through which the old wrapper received the user CLI to run. */
const LEGACY_CLI_PATH_ENV = 'AIRLOCK_CLI_PATH';
/** Extension of the old Codex wrapper config file. It is `<stem>.json` next to the executable. */
const LEGACY_CODEX_CONFIG_EXTENSION = '.json';
/** Name of the old wrapper directory under the user local data directory. */
const LEGACY_APP_DIR = 'airlock';
/** Directories old Airlock created under the wrapper base directory. */
const LEGACY_WRAPPER_SUBDIRS: readonly string[] = ['bin', 'logs'];
const LEGACY_SHADOWS_DIR = 'shadows';
const LEGACY_METADATA_EXTENSION = '.json';
const LEGACY_SHADOW_HASH_ALGORITHM = 'sha256';
const LEGACY_SHADOW_NAME_LENGTH = 16;
const WINDOWS_PLATFORM = 'win32';
const MACOS_PLATFORM = 'darwin';
const WINDOWS_EXE_SUFFIX = '.exe';
const LOCAL_APP_DATA_ENV = 'LOCALAPPDATA';
const XDG_DATA_HOME_ENV = 'XDG_DATA_HOME';
const WINDOWS_LOCAL_DATA_DIRS: readonly string[] = ['AppData', 'Local'];
const MACOS_LOCAL_DATA_DIRS: readonly string[] = ['Library', 'Application Support'];
const LINUX_LOCAL_DATA_DIRS: readonly string[] = ['.local', 'share'];

/** Finds old Airlock among the installed extensions. Picks only an extension with the same name that declares the old extension's command. */
export function findLegacyExtensions(extensions: readonly ExtensionEntry[]): LegacyExtension[] {
    return extensions
        .filter((extension) => extension.packageJSON.name === LEGACY_EXTENSION_NAME && declaresCommand(extension.packageJSON.contributes, LEGACY_SIGNATURE_COMMAND))
        .map((extension) => ({ id: extension.id, version: typeof extension.packageJSON.version === 'string' ? extension.packageJSON.version : '' }));
}

function declaresCommand(contributes: unknown, command: string): boolean {
    const commands = (contributes as { commands?: unknown } | undefined)?.commands;
    return Array.isArray(commands) && commands.some((entry) => (entry as { command?: unknown } | null)?.command === command);
}

/** Checks whether a setting value points to an old wrapper executable (name equals stem; on Windows .exe and case are ignored). */
export function isLegacyWrapper(value: string | undefined, stem: string, windows: boolean): boolean {
    const trimmed = value?.trim() ?? '';
    if (trimmed === '') {
        return false;
    }
    const pathApi = windows ? win32 : posix;
    const base = pathApi.basename(trimmed);
    if (!windows) {
        return base === stem;
    }
    const lower = base.toLowerCase();
    return lower === stem || lower === `${stem}${WINDOWS_EXE_SUFFIX}`;
}

/** Reads the claudeCode.environmentVariables setting value. Drops entries whose name or value is not a string. */
export function parseEnvironmentVariables(value: unknown): EnvironmentVariable[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is EnvironmentVariable => typeof item?.name === 'string' && item.name !== '' && typeof item?.value === 'string');
}

/**
 * Plans the cleanup of the official extension settings that old Airlock changed.
 * - claudeProcessWrapper and chatgpt.cliExecutable pointing to a wrapper are cleared. User CLI paths that old Airlock moved aside are
 *   not restored, because they are local paths and the official extension running on the remote host would fail to start. The paths are collected to be reported.
 * - The old wrapper-only entries (AIRLOCK_*) are removed from claudeCode.environmentVariables. Other entries are left as they are.
 * codexCliPath is the cliPath value of the old Codex wrapper config file.
 */
export function planSettingsCleanup(settings: AgentSettings, codexCliPath: string | undefined, windows: boolean): SettingsCleanup {
    const clearClaudeWrapper = isLegacyWrapper(settings.claudeWrapper, LEGACY_CLAUDE_WRAPPER_STEM, windows);
    const clearCodexExecutable = isLegacyWrapper(settings.codexExecutable, LEGACY_CODEX_WRAPPER_STEM, windows);
    const kept = settings.claudeEnvironment.filter((variable) => !LEGACY_ENVIRONMENT_NAMES.includes(variable.name));
    const claudeEnvironment = kept.length !== settings.claudeEnvironment.length ? kept : undefined;
    const previousCliPaths: string[] = [];
    const claudeCliPath = settings.claudeEnvironment.find((variable) => variable.name === LEGACY_CLI_PATH_ENV)?.value.trim();
    if (claudeCliPath) {
        previousCliPaths.push(claudeCliPath);
    }
    if (clearCodexExecutable && codexCliPath?.trim()) {
        previousCliPaths.push(codexCliPath.trim());
    }
    return { clearClaudeWrapper, claudeEnvironment, clearCodexExecutable, previousCliPaths };
}

/** Checks whether there are settings to clean up. */
export function needsSettingsCleanup(plan: SettingsCleanup): boolean {
    return plan.clearClaudeWrapper || plan.clearCodexExecutable || plan.claudeEnvironment !== undefined;
}

/** Reads the official extension settings that old Airlock may have changed from the parsed content of one user settings file. */
export function agentSettingsFrom(settings: Record<string, unknown>): AgentSettings {
    const wrapper = settings[CLAUDE_WRAPPER_SETTING];
    const executable = settings[CODEX_EXECUTABLE_SETTING];
    return {
        claudeWrapper: typeof wrapper === 'string' ? wrapper : undefined,
        claudeEnvironment: parseEnvironmentVariables(settings[CLAUDE_ENVIRONMENT_SETTING]),
        codexExecutable: typeof executable === 'string' ? executable : undefined,
    };
}

/** Names of the settings the plan changes, in the order of the edits. */
export function settingsCleanupNames(plan: SettingsCleanup): string[] {
    const names: string[] = [];
    if (plan.clearClaudeWrapper) {
        names.push(CLAUDE_WRAPPER_SETTING);
    }
    if (plan.claudeEnvironment !== undefined) {
        names.push(CLAUDE_ENVIRONMENT_SETTING);
    }
    if (plan.clearCodexExecutable) {
        names.push(CODEX_EXECUTABLE_SETTING);
    }
    return names;
}

/**
 * Edits of one user settings file that carry out the cleanup plan. The environment variable list is filtered from the value in the file,
 * so entries this extension does not understand are kept as they are. An empty list removes the setting.
 */
export function settingsCleanupEdits(settings: Record<string, unknown>, plan: SettingsCleanup): SettingsEdit[] {
    const edits: SettingsEdit[] = [];
    if (plan.clearClaudeWrapper) {
        edits.push({ path: [CLAUDE_WRAPPER_SETTING], value: undefined });
    }
    if (plan.claudeEnvironment !== undefined) {
        const value = settings[CLAUDE_ENVIRONMENT_SETTING];
        const kept = Array.isArray(value) ? value.filter((item) => !isLegacyEnvironmentEntry(item)) : [];
        edits.push({ path: [CLAUDE_ENVIRONMENT_SETTING], value: kept.length > 0 ? kept : undefined });
    }
    if (plan.clearCodexExecutable) {
        edits.push({ path: [CODEX_EXECUTABLE_SETTING], value: undefined });
    }
    return edits;
}

function isLegacyEnvironmentEntry(item: unknown): boolean {
    const name = typeof item === 'object' && item !== null ? (item as { name?: unknown }).name : undefined;
    return typeof name === 'string' && LEGACY_ENVIRONMENT_NAMES.includes(name);
}

/** Path of the old Codex wrapper config file. It is `airlock-codex-wrapper.json` next to the executable. */
export function legacyCodexConfigPath(executable: string, windows: boolean): string {
    const pathApi = windows ? win32 : posix;
    return pathApi.join(pathApi.dirname(executable.trim()), `${LEGACY_CODEX_WRAPPER_STEM}${LEGACY_CODEX_CONFIG_EXTENSION}`);
}

/** Extracts cliPath from the content of the old Codex wrapper config file. undefined if missing or the format differs. */
export function parseLegacyCodexCliPath(raw: unknown): string | undefined {
    const cliPath = (raw as { cliPath?: unknown } | null)?.cliPath;
    return typeof cliPath === 'string' && cliPath.trim() !== '' ? cliPath : undefined;
}

/**
 * User local data directory. Follows the same rule as dirs::data_local_dir() used by the old wrapper.
 * %LOCALAPPDATA% on Windows, ~/Library/Application Support on macOS, otherwise $XDG_DATA_HOME or ~/.local/share.
 */
export function localDataDir(platform: string, env: NodeJS.ProcessEnv, home: string): string {
    if (platform === WINDOWS_PLATFORM) {
        const localAppData = env[LOCAL_APP_DATA_ENV]?.trim();
        return localAppData ? localAppData : win32.join(home, ...WINDOWS_LOCAL_DATA_DIRS);
    }
    if (platform === MACOS_PLATFORM) {
        return posix.join(home, ...MACOS_LOCAL_DATA_DIRS);
    }
    const xdg = env[XDG_DATA_HOME_ENV]?.trim();
    return xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, ...LINUX_LOCAL_DATA_DIRS);
}

/**
 * Directory where old Airlock put the wrapper executables and logs. Under airlock.storageRoot if it was set, otherwise `airlock` under the local data directory.
 * Other VS Code installs on the same machine (portable, test instances, etc.) may share this location.
 */
export function legacyWrapperDirs(storageRootOverride: string | undefined, platform: string, env: NodeJS.ProcessEnv, home: string): string[] {
    const pathApi = platform === WINDOWS_PLATFORM ? win32 : posix;
    const base = storageRootOverride ?? pathApi.join(localDataDir(platform, env, home), LEGACY_APP_DIR);
    return LEGACY_WRAPPER_SUBDIRS.map((dir) => pathApi.join(base, dir));
}

/**
 * Candidates for the old Airlock storage. airlock.storageRoot comes first if it was set, then the old extension ID folder under the parent folder of the extension storage.
 * VS Code uses the lowercase extension ID for the extension storage folder name (confirmed with `globalStorage/local.airlock`).
 */
export function legacyStorageRoots(globalStorageParent: string, storageRootOverride: string | undefined, extensionIds: readonly string[], windows: boolean): string[] {
    const pathApi = windows ? win32 : posix;
    const ids = [...new Set([LEGACY_DEFAULT_EXTENSION_ID, ...extensionIds].map((id) => id.toLowerCase()))];
    const roots = [...(storageRootOverride !== undefined ? [storageRootOverride] : []), ...ids.map((id) => pathApi.join(globalStorageParent, id))];
    return [...new Set(roots)];
}

/** Directory that holds the shadow folders inside the old storage. */
export function legacyShadowsDir(storageRoot: string, windows: boolean): string {
    return (windows ? win32 : posix).join(storageRoot, LEGACY_SHADOWS_DIR);
}

/** Computes the old shadow directory name from the remote host and remote path. The conversation history folder can still be found after the old storage is deleted. */
export function legacyShadowDirName(remoteAuthority: string, remotePath: string): string {
    return createHash(LEGACY_SHADOW_HASH_ALGORITHM).update(`${remoteAuthority}\n${remotePath}`).digest('hex').slice(0, LEGACY_SHADOW_NAME_LENGTH);
}

/** Path of the old shadow directory. It was the working folder of the local CLI in the old Airlock window. */
export function legacyShadowPath(storageRoot: string, remoteAuthority: string, remotePath: string, windows: boolean): string {
    return (windows ? win32 : posix).join(legacyShadowsDir(storageRoot, windows), legacyShadowDirName(remoteAuthority, remotePath));
}

/** Picks the shadow directory names that have old session metadata from the shadows folder listing. Files such as `.mcp.json` in the same folder are something else. */
export function legacySessionDirNames(fileNames: string[]): string[] {
    return fileNames
        .filter((name) => name.endsWith(LEGACY_METADATA_EXTENSION))
        .map((name) => name.slice(0, -LEGACY_METADATA_EXTENSION.length))
        .filter((stem) => stem.length > 0 && !stem.includes('.'))
        .sort();
}

/** File name of the old session metadata. */
export function legacySessionFileName(dirName: string): string {
    return `${dirName}${LEGACY_METADATA_EXTENSION}`;
}

/** Reads old session metadata. Returns undefined if the format does not match. */
export function parseLegacySession(dirName: string, text: string): LegacySession | undefined {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const { shadowPath, remoteAuthority, remotePath } = value as Record<string, unknown>;
    if (!isNonEmptyString(shadowPath) || !isNonEmptyString(remoteAuthority) || !isNonEmptyString(remotePath)) {
        return undefined;
    }
    return { dirName, shadowPath, remoteAuthority, remotePath };
}

/** Merges a newly read list into the saved session list. For the same shadow path the newly read value wins. The result is ordered by shadow path. */
export function mergeLegacySessions(saved: readonly LegacySession[], found: readonly LegacySession[]): LegacySession[] {
    const byPath = new Map<string, LegacySession>();
    for (const session of [...saved, ...found]) {
        byPath.set(session.shadowPath, session);
    }
    return [...byPath.values()].sort((a, b) => (a.shadowPath < b.shadowPath ? -1 : a.shadowPath > b.shadowPath ? 1 : 0));
}

/** Reads the content of the saved session list file. Drops entries with a different format. */
export function parseLegacySessionList(text: string): LegacySession[] {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return [];
    }
    const sessions = (value as { sessions?: unknown } | null)?.sessions;
    if (!Array.isArray(sessions)) {
        return [];
    }
    return sessions.flatMap((entry) => {
        const dirName = (entry as { dirName?: unknown } | null)?.dirName;
        const parsed = typeof dirName === 'string' ? parseLegacySession(dirName, JSON.stringify(entry)) : undefined;
        return parsed ? [parsed] : [];
    });
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

/** The part of a workspace folder used for detection. Same shape as vscode.WorkspaceFolder.uri. */
export interface WorkspaceFolderInfo {
    scheme: string;
    authority: string;
    path: string;
    fsPath: string;
}

/** End of an old shadow folder path (`.../shadows/<16 hex digits>`). */
const LEGACY_SHADOW_DIR = /[\\/]shadows[\\/][0-9a-f]{16}$/;
const LOCAL_SCHEME = 'file';

/**
 * If this window is an old Airlock workspace (local shadow folder + remote folder), returns the remote folder. Otherwise undefined.
 * Removing the old extension deletes the workspace file and the shadow, and the workspace settings make the official extensions run locally, so the window must be reopened with the remote folder.
 */
export function legacyWorkspaceRemote(folders: readonly WorkspaceFolderInfo[]): RemoteFolder | undefined {
    const hasShadow = folders.some((folder) => folder.scheme === LOCAL_SCHEME && LEGACY_SHADOW_DIR.test(folder.fsPath));
    const remote = folders.find((folder) => folder.scheme === REMOTE_SCHEME);
    return hasShadow && remote ? { authority: remote.authority, path: remote.path } : undefined;
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Validates the old Airlock remote data response of the remote extension. undefined if the format differs. */
export function parseLegacyRemoteData(raw: unknown): LegacyRemoteData | undefined {
    const value = raw as Partial<LegacyRemoteData> | null;
    if (typeof value !== 'object' || value === null || typeof value.path !== 'string' || typeof value.exists !== 'boolean' || !isCount(value.bytes) || !isCount(value.inUse) || !isCount(value.orphaned)) {
        return undefined;
    }
    return { path: value.path, exists: value.exists, bytes: value.bytes, inUse: value.inUse, orphaned: value.orphaned };
}

/** Validates the old Airlock remote data cleanup response of the remote extension. undefined if the format differs. */
export function parseLegacyRemoteCleanup(raw: unknown): LegacyRemoteCleanup | undefined {
    const value = raw as Partial<LegacyRemoteCleanup> | null;
    if (typeof value !== 'object' || value === null || typeof value.removed !== 'boolean' || !isCount(value.stopped)) {
        return undefined;
    }
    return typeof value.reason === 'string' ? { removed: value.removed, stopped: value.stopped, reason: value.reason } : { removed: value.removed, stopped: value.stopped };
}
