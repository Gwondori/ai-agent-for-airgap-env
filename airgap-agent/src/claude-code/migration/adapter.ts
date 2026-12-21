/**
 * Claude Code 대화 기록 이전 입출력. 로컬 파일은 node:fs, 원격 파일은 vscode.workspace.fs(원격 파일시스템 프로바이더)로 다룬다.
 * 원격 확장 호스트에서만 알 수 있는 값과 수정 시각 지정은 원격 확장 명령으로 맡긴다.
 * 잠금, 원격 파일 쓰기·읽기 같은 공용 입출력은 core/migration/adapter 에 있다.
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

/** 로컬 CLI 설정 디렉터리 후보. */
export function localConfigDirs(): string[] {
    const variables = parseEnvironmentVariables(vscode.workspace.getConfiguration(CLAUDE_SECTION).get<unknown>(CLAUDE_ENVIRONMENT_KEY));
    const setting = variables.find((variable) => variable.name === CLAUDE_CONFIG_ENV)?.value;
    return localClaudeConfigDirs(setting, process.env[CLAUDE_CONFIG_ENV], os.homedir(), path);
}

/** 폴더 바로 아래의 하위 폴더 이름. 없으면 빈 목록. */
export async function listSubdirectories(dir: string): Promise<string[]> {
    try {
        return (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    } catch {
        return [];
    }
}

/** 폴더 아래 모든 파일을 상대경로(`/` 구분)와 크기·수정 시각으로 나열한다. 심볼릭 링크는 따라가지 않는다. */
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

/** 상대경로(`/` 구분)를 로컬 절대경로로 바꾼다. */
export function localPath(dir: string, relativePath: string): string {
    return path.join(dir, ...relativePath.split(RELATIVE_SEPARATOR));
}

export async function readLocalFile(file: string): Promise<Uint8Array> {
    return readFile(file);
}

/** 빈 하위 폴더를 깊은 곳부터 지우고, 폴더 자신도 비었으면 지운다. 폴더 자신을 지웠으면 true. */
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

/** 원격 CLI 설정 디렉터리와 프로젝트 폴더의 실제 경로를 원격 확장에 묻는다. */
export async function remoteClaudeLocation(projectPath: string): Promise<ClaudeLocation> {
    const request: ClaudeLocationRequest = { projectPath };
    const location = await vscode.commands.executeCommand<ClaudeLocation | undefined>(CLAUDE_LOCATION_COMMAND, request);
    if (typeof location?.configDir !== 'string' || typeof location.projectPath !== 'string' || typeof location.retention?.days !== 'number' || typeof location.retention.userSettingsFile !== 'string') {
        throw new Error('the remote extension did not return the Claude Code location');
    }
    return location;
}

/** 원격 파일 수정 시각을 원격 확장으로 지정한다. 바꾸지 못한 경로를 반환한다. */
export async function setRemoteModifiedTimes(files: ModifiedTime[]): Promise<string[]> {
    const request: SetModifiedTimesRequest = { files };
    const result = await vscode.commands.executeCommand<SetModifiedTimesResult | undefined>(SET_MODIFIED_TIMES_COMMAND, request);
    return Array.isArray(result?.failed) ? result.failed : files.map((file) => file.path);
}
