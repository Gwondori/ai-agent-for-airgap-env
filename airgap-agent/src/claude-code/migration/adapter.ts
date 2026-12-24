/**
 * I/O for Claude Code conversation history migration. Local files use node:fs, remote files use vscode.workspace.fs (the remote file system provider).
 * Values only the remote extension host can know and setting modification times are delegated to remote extension commands.
 * Shared I/O such as locks and remote file read/write is in core/migration/adapter.
 */

import { readdir, readFile, rmdir } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import type { ClaudeLocation, ClaudeLocationRequest, ModifiedTime, SetModifiedTimesRequest, SetModifiedTimesResult } from 'airgap-agent-common/claude-code';
import * as vscode from 'vscode';

import { statFile } from '../../core/migration/adapter';
import type { MigrationFile } from '../../core/migration/model';
import { parseEnvironmentVariables } from '../../legacy/service';
import { localClaudeConfigDirs } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';
const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
const RELATIVE_SEPARATOR = '/';

/** Candidate local CLI config directories. */
export function localConfigDirs(): string[] {
    const variables = parseEnvironmentVariables(vscode.workspace.getConfiguration(CLAUDE_SECTION).get<unknown>(CLAUDE_ENVIRONMENT_KEY));
    const setting = variables.find((variable) => variable.name === CLAUDE_CONFIG_ENV)?.value;
    return localClaudeConfigDirs(setting, process.env[CLAUDE_CONFIG_ENV], os.homedir(), path);
}

/** Names of subfolders directly under a folder. Empty list if none. */
export async function listSubdirectories(dir: string): Promise<string[]> {
    try {
        return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
        return [];
    }
}

/** Lists all files under a folder with relative path (`/` separated), size and modification time. Does not follow symbolic links. */
export async function scanFiles(dir: string, prefix = ''): Promise<MigrationFile[]> {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    const files: MigrationFile[] = [];
    for (const entry of entries) {
        const absolute = path.join(dir, entry.name);
        const relativePath = prefix ? `${prefix}${RELATIVE_SEPARATOR}${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            files.push(...(await scanFiles(absolute, relativePath)));
        } else if (entry.isFile()) {
            const info = await statFile(absolute);
            if (info) {
                files.push({ relativePath, ...info });
            }
        }
    }
    return files;
}

/** Converts a relative path (`/` separated) to a local absolute path. */
export function localPath(dir: string, relativePath: string): string {
    return path.join(dir, ...relativePath.split(RELATIVE_SEPARATOR));
}

export async function readLocalFile(file: string): Promise<Uint8Array> {
    return readFile(file);
}

/** Deletes empty subfolders from the deepest first, and the folder itself if it is empty. Returns true if the folder itself was deleted. */
export async function removeEmptyDirectories(dir: string): Promise<boolean> {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return false;
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            await removeEmptyDirectories(path.join(dir, entry.name));
        }
    }
    try {
        await rmdir(dir);
        return true;
    } catch {
        return false;
    }
}

/** Asks the remote extension for the remote CLI config directory and the real path of the project folder. */
export async function remoteClaudeLocation(projectPath: string): Promise<ClaudeLocation> {
    const request: ClaudeLocationRequest = { projectPath };
    const location = await vscode.commands.executeCommand<ClaudeLocation | undefined>(CLAUDE_LOCATION_COMMAND, request);
    if (typeof location?.configDir !== 'string' || typeof location.projectPath !== 'string' || typeof location.retention?.days !== 'number' || typeof location.retention.userSettingsFile !== 'string') {
        throw new Error('the remote extension did not return the Claude Code location');
    }
    return location;
}

/** Sets remote file modification times through the remote extension. Returns the paths that could not be changed. */
export async function setRemoteModifiedTimes(files: ModifiedTime[]): Promise<string[]> {
    const request: SetModifiedTimesRequest = { files };
    const result = await vscode.commands.executeCommand<SetModifiedTimesResult | undefined>(SET_MODIFIED_TIMES_COMMAND, request);
    return Array.isArray(result?.failed) ? result.failed : files.map((file) => file.path);
}
