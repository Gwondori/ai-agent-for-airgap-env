/**
 * Claude Code 대화 기록 이전 입출력. 로컬 파일은 node:fs, 원격 파일은 vscode.workspace.fs(원격 파일시스템 프로바이더)로 다룬다.
 * 원격 확장 호스트에서만 알 수 있는 값과 수정 시각 지정은 원격 확장 명령으로 맡긴다.
 */

import { mkdir, open, readdir, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import type { ClaudeLocation, ClaudeLocationRequest, ModifiedTime, SetModifiedTimesRequest, SetModifiedTimesResult } from 'airgap-agent-common/claude-code';
import * as vscode from 'vscode';

import { parseEnvironmentVariables } from '../../legacy/service';
import type { MigrationFile } from './model';
import { localClaudeConfigDirs, UPLOAD_SUFFIX } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';
const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
const RELATIVE_SEPARATOR = '/';
const FILE_NOT_FOUND = 'FileNotFound';
const FILE_EXISTS = 'FileExists';
const ALREADY_EXISTS = 'EEXIST';
/** 이전 잠금 파일을 버려진 것으로 보는 시간. 창이 이전 도중 닫히면 잠금이 남는다. */
const LOCK_STALE_MS = 60 * 60 * 1000;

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

/** 파일의 크기와 수정 시각. 없으면 undefined. */
export async function statFile(file: string): Promise<{ size: number; mtimeMs: number } | undefined> {
    try {
        const info = await stat(file);
        return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : undefined;
    } catch {
        return undefined;
    }
}

export async function readLocalFile(file: string): Promise<Uint8Array> {
    return readFile(file);
}

export async function deleteLocalFile(file: string): Promise<void> {
    await unlink(file);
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

/**
 * 이전 잠금을 잡는다. 여러 창이 같은 폴더를 동시에 옮기지 않게 한다. 잡았으면 true.
 * 버려진 잠금(창이 이전 도중 닫힌 경우)은 한 번 지우고 다시 시도한다.
 */
export async function acquireLock(file: string): Promise<boolean> {
    await mkdir(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const handle = await open(file, 'wx');
            await handle.writeFile(`${process.pid}\n`);
            await handle.close();
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== ALREADY_EXISTS) {
                throw err;
            }
            const info = await stat(file).catch(() => undefined);
            if (info && Date.now() - info.mtimeMs < LOCK_STALE_MS) {
                return false;
            }
            await unlink(file).catch(() => undefined);
        }
    }
    return false;
}

export async function releaseLock(file: string): Promise<void> {
    await unlink(file).catch(() => undefined);
}

/** 원격 CLI 설정 디렉터리와 프로젝트 폴더의 실제 경로를 원격 확장에 묻는다. */
export async function remoteClaudeLocation(projectPath: string): Promise<ClaudeLocation> {
    const request: ClaudeLocationRequest = { projectPath };
    const location = await vscode.commands.executeCommand<ClaudeLocation | undefined>(CLAUDE_LOCATION_COMMAND, request);
    if (typeof location?.configDir !== 'string' || typeof location.projectPath !== 'string') {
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

/** 원격 파일을 읽는다. 없으면 undefined. 그 밖의 오류는 던진다. */
export async function readRemoteFile(uri: vscode.Uri): Promise<Uint8Array | undefined> {
    try {
        return await vscode.workspace.fs.readFile(uri);
    } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === FILE_NOT_FOUND) {
            return undefined;
        }
        throw err;
    }
}

/**
 * 원격 파일을 만든다. 임시 이름으로 다 쓴 뒤 이름을 바꾸므로, 중간에 멈춰도 불완전한 파일이 제 이름으로 남지 않는다.
 * 그사이 같은 이름의 파일이 생겼으면 덮어쓰지 않고 false 를 반환한다.
 */
export async function createRemoteFile(uri: vscode.Uri, bytes: Uint8Array): Promise<boolean> {
    const temp = uri.with({ path: `${uri.path}${UPLOAD_SUFFIX}` });
    await vscode.workspace.fs.createDirectory(uri.with({ path: path.posix.dirname(uri.path) }));
    await vscode.workspace.fs.writeFile(temp, bytes);
    try {
        await vscode.workspace.fs.rename(temp, uri, { overwrite: false });
        return true;
    } catch (err) {
        await vscode.workspace.fs.delete(temp).then(undefined, () => undefined);
        if (err instanceof vscode.FileSystemError && err.code === FILE_EXISTS) {
            return false;
        }
        throw err;
    }
}
