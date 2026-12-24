/**
 * OS/vscode adapter for detecting and cleaning up old Airlock. Reads and writes installed extensions, official extension user settings and old storage files,
 * and asks the remote extension about and cleans up old Airlock leftovers on the remote host.
 */

import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';

import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';
import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../core/files';
import type { AgentSettings, EnvironmentVariable, LegacyExtension, LegacySession } from './model';
import { findLegacyExtensions, legacySessionDirNames, legacySessionFileName, parseEnvironmentVariables, parseLegacyCodexCliPath, parseLegacyRemoteCleanup, parseLegacyRemoteData, parseLegacySession, parseLegacySessionList } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_WRAPPER_KEY = 'claudeProcessWrapper';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';
const CODEX_SECTION = 'chatgpt';
const CODEX_EXECUTABLE_KEY = 'cliExecutable';
/** Storage location setting of old Airlock. Readable if it remains in the user settings file even after the old extension is removed. */
const LEGACY_SECTION = 'airlock';
const LEGACY_STORAGE_ROOT_KEY = 'storageRoot';
const TEXT_ENCODING = 'utf8';
const SESSION_LIST_VERSION = 1;

/** Old Airlock extensions enabled in this profile. Disabled extensions do not run, so they are not listed. */
export function installedLegacyExtensions(): LegacyExtension[] {
    return findLegacyExtensions(vscode.extensions.all);
}

/** Reads a user value from the settings file. This is the value in the user settings file, not a window or workspace value. */
function userValue<T>(section: string, key: string): T | undefined {
    return vscode.workspace.getConfiguration(section).inspect<T>(key)?.globalValue;
}

/** Reads the official extension user settings that old Airlock may have changed. */
export function readAgentSettings(): AgentSettings {
    return {
        claudeWrapper: userValue<string>(CLAUDE_SECTION, CLAUDE_WRAPPER_KEY),
        claudeEnvironment: parseEnvironmentVariables(userValue<unknown>(CLAUDE_SECTION, CLAUDE_ENVIRONMENT_KEY)),
        codexExecutable: userValue<string>(CODEX_SECTION, CODEX_EXECUTABLE_KEY),
    };
}

/** The airlock.storageRoot user setting of old Airlock. undefined if empty. */
export function legacyStorageRootOverride(): string | undefined {
    const value = userValue<unknown>(LEGACY_SECTION, LEGACY_STORAGE_ROOT_KEY);
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Setting names used to detect changes to official extension settings. */
export const WATCHED_SETTINGS: readonly string[] = [`${CLAUDE_SECTION}.${CLAUDE_WRAPPER_KEY}`, `${CLAUDE_SECTION}.${CLAUDE_ENVIRONMENT_KEY}`, `${CODEX_SECTION}.${CODEX_EXECUTABLE_KEY}`];

/** Clears the claudeCode.claudeProcessWrapper user setting. VS Code rejects it if the setting is not registered because the Claude Code extension is absent. */
export async function clearClaudeWrapper(): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(CLAUDE_WRAPPER_KEY, undefined, vscode.ConfigurationTarget.Global);
}

/** Writes the claudeCode.environmentVariables user setting. Clears the setting if empty. */
export async function writeClaudeEnvironment(variables: EnvironmentVariable[]): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(CLAUDE_ENVIRONMENT_KEY, variables.length > 0 ? variables : undefined, vscode.ConfigurationTarget.Global);
}

/** Clears the chatgpt.cliExecutable user setting. VS Code rejects it if the setting is not registered because the Codex extension is absent. */
export async function clearCodexExecutable(): Promise<void> {
    await vscode.workspace.getConfiguration(CODEX_SECTION).update(CODEX_EXECUTABLE_KEY, undefined, vscode.ConfigurationTarget.Global);
}

/** Reads the user CLI path from the old Codex wrapper config file. undefined if missing or unreadable. */
export async function readLegacyCodexCliPath(configFile: string): Promise<string | undefined> {
    try {
        return parseLegacyCodexCliPath(JSON.parse(await readFile(configFile, TEXT_ENCODING)));
    } catch {
        return undefined;
    }
}

/** Reads session metadata from the shadows folder of the old storage. Empty list if the folder does not exist. */
export async function readLegacySessions(shadowsDir: string): Promise<LegacySession[]> {
    let names: string[];
    try {
        names = await readdir(shadowsDir);
    } catch {
        return [];
    }
    const sessions: LegacySession[] = [];
    for (const dirName of legacySessionDirNames(names)) {
        try {
            const session = parseLegacySession(dirName, await readFile(path.join(shadowsDir, legacySessionFileName(dirName)), TEXT_ENCODING));
            if (session) {
                sessions.push(session);
            }
        } catch {
            // Skip unreadable files.
        }
    }
    return sessions;
}

/** Reads the old session list copied into this extension's storage. Empty list if none. */
export async function readSavedSessions(file: string): Promise<LegacySession[]> {
    const text = await readTextFile(file);
    return text === undefined ? [] : parseLegacySessionList(text);
}

/** Writes the old session list to this extension's storage. Writes to a temporary file and renames it so that partial content is never left. */
export async function writeSavedSessions(file: string, sessions: LegacySession[]): Promise<void> {
    await writeJsonFile(file, { version: SESSION_LIST_VERSION, sessions });
}

/** Asks the remote extension about the old Codex directory and old exec-server state left on this window's remote host. undefined if the response format differs. */
export async function legacyRemoteData(): Promise<LegacyRemoteData | undefined> {
    return parseLegacyRemoteData(await vscode.commands.executeCommand<unknown>(LEGACY_REMOTE_DATA_COMMAND));
}

/** Has the remote extension clean up the old Codex directory left on this window's remote host. undefined if the response format differs. */
export async function cleanLegacyRemoteData(): Promise<LegacyRemoteCleanup | undefined> {
    return parseLegacyRemoteCleanup(await vscode.commands.executeCommand<unknown>(CLEAN_LEGACY_REMOTE_DATA_COMMAND));
}
