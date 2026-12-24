/**
 * Remote Claude Code command boundary. Handles the local extension's requests to move conversation history.
 */

import { readdir, readFile, realpath, utimes } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ClaudeLocation, ClaudeRetention, SetModifiedTimesResult } from 'airgap-agent-common/claude-code';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { CLAUDE_CONFIG_ENV, isInsideDir, MANAGED_DROP_IN_DIR, managedSettingsDir, parseLocationRequest, parseSetTimesRequest, projectsDir, resolveClaudeConfigDir, resolveRetention, retentionCandidates } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';

/** Config directory the official extension on the remote host passes to the CLI. */
function claudeConfigDir(): string {
    const setting = vscode.workspace.getConfiguration(CLAUDE_SECTION).get<unknown>(CLAUDE_ENVIRONMENT_KEY);
    return resolveClaudeConfigDir(setting, process.env[CLAUDE_CONFIG_ENV], os.homedir());
}

/** Reports the remote CLI config directory and the real path of the project folder. */
export async function claudeLocation(raw: unknown): Promise<ClaudeLocation> {
    const request = parseLocationRequest(raw);
    if (!request) {
        throw new Error('invalid claude location request');
    }
    let projectPath = request.projectPath;
    try {
        projectPath = await realpath(request.projectPath);
    } catch (err) {
        logger().warn(`realpath ${request.projectPath} failed: ${err}`);
    }
    const configDir = claudeConfigDir();
    const location = { configDir, projectPath, retention: await claudeRetention(configDir, projectPath) };
    logger().info(`claude location config=${location.configDir} project=${location.projectPath} retention=${location.retention.days}d (${location.retention.source})`);
    return location;
}

/** Retention period the remote CLI uses when it starts in this project. Only reads the settings files. */
async function claudeRetention(configDir: string, projectPath: string): Promise<ClaudeRetention> {
    const managedDir = managedSettingsDir(process.platform);
    const dropIns = managedDir ? await listNames(path.posix.join(managedDir, MANAGED_DROP_IN_DIR)) : [];
    const candidates = retentionCandidates(configDir, projectPath, managedDir, dropIns);
    const texts = await Promise.all(candidates.map((candidate) => readText(candidate.file)));
    return resolveRetention(candidates, texts, configDir);
}

async function listNames(dir: string): Promise<string[]> {
    try {
        return await readdir(dir);
    } catch {
        return [];
    }
}

async function readText(file: string): Promise<string | undefined> {
    try {
        return await readFile(file, 'utf8');
    } catch {
        return undefined;
    }
}

/** Sets the modification time of conversation history files. Only changes files under `projects/` of the config directory. */
export async function setModifiedTimes(raw: unknown): Promise<SetModifiedTimesResult> {
    const request = parseSetTimesRequest(raw);
    if (!request) {
        throw new Error('invalid set modified times request');
    }
    const projects = projectsDir(claudeConfigDir());
    const failed: string[] = [];
    for (const file of request.files) {
        if (!isInsideDir(file.path, projects)) {
            failed.push(file.path);
            continue;
        }
        const time = new Date(file.mtimeMs);
        try {
            await utimes(file.path, time, time);
        } catch {
            failed.push(file.path);
        }
    }
    logger().info(`set modified times on ${request.files.length - failed.length} file(s), ${failed.length} failed`);
    return { failed };
}
