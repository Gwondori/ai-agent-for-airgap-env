/**
 * 설치·초기 설정의 OS/vscode 어댑터. wrapper 배치, 공식 확장 사용자 설정 읽기·쓰기, 원격 확장 확인·설치를 담당한다.
 */

import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';

import { PING_COMMAND } from 'airlock-common/remote';
import type { RemotePing } from 'airlock-common/remote';
import * as vscode from 'vscode';

import type { EnvironmentVariable } from '../claude-code/selfcheck/model';
import { parseEnvironmentVariables } from '../claude-code/selfcheck/service';
import type { BundledRemote } from './model';

const CLAUDE_SECTION = 'claudeCode';
const WRAPPER_KEY = 'claudeProcessWrapper';
const ENVIRONMENT_KEY = 'environmentVariables';
const INSTALL_FROM_VSIX_COMMAND = 'workbench.extensions.command.installFromVSIX';
/** VSIX 설치를 기다리는 최대 시간. 원격으로 파일을 올리는 시간을 포함한다. */
const INSTALL_TIMEOUT_MS = 120_000;
const HASH_ALGORITHM = 'sha256';
const STAGED_SUFFIX = '.new';
const PREVIOUS_SUFFIX = '.old';
const EXECUTABLE_MODE = 0o755;
const WINDOWS_PLATFORM = 'win32';
const TEXT_ENCODING = 'utf8';

async function fileHash(file: string): Promise<string | undefined> {
    try {
        return createHash(HASH_ALGORITHM).update(await readFile(file)).digest('hex');
    } catch {
        return undefined;
    }
}

async function removeIfPossible(file: string): Promise<boolean> {
    try {
        await unlink(file);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
}

/**
 * 확장에 들어 있는 wrapper 를 고정 위치로 복사한다. 내용이 같으면 그대로 둔다. 바꿨으면 true 를 반환한다.
 * Windows 에서 실행 중인 exe 는 덮어쓸 수 없지만 이름은 바꿀 수 있으므로, 기존 파일을 .old 로 옮긴 뒤 새 파일을 넣는다.
 * 실행 중인 세션은 이전 파일로 계속 실행되고, .old 는 다음 배치 때 지운다.
 */
export async function deployWrapper(source: string, target: string): Promise<boolean> {
    if ((await fileHash(source)) === (await fileHash(target))) {
        return false;
    }
    await mkdir(path.dirname(target), { recursive: true });
    const staged = `${target}${STAGED_SUFFIX}`;
    const previous = `${target}${PREVIOUS_SUFFIX}`;
    await copyFile(source, staged);
    if (process.platform !== WINDOWS_PLATFORM) {
        await chmod(staged, EXECUTABLE_MODE);
    }
    if (!(await removeIfPossible(previous))) {
        throw new Error(`${previous} is still in use by a running Claude session`);
    }
    try {
        await rename(target, previous);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw err;
        }
    }
    await rename(staged, target);
    await removeIfPossible(previous);
    return true;
}

/** 사용자 설정에 저장된 claudeProcessWrapper 값. 창 범위 값이 아니라 사용자 설정 파일의 값이다. */
export function userWrapperSetting(): string | undefined {
    return vscode.workspace.getConfiguration(CLAUDE_SECTION).inspect<string>(WRAPPER_KEY)?.globalValue;
}

/** 사용자 설정에 저장된 claudeCode.environmentVariables. */
export function userEnvironmentSetting(): EnvironmentVariable[] {
    return parseEnvironmentVariables(vscode.workspace.getConfiguration(CLAUDE_SECTION).inspect(ENVIRONMENT_KEY)?.globalValue);
}

/** claudeProcessWrapper 사용자 설정을 기록한다. */
export async function writeUserWrapperSetting(wrapper: string): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(WRAPPER_KEY, wrapper, vscode.ConfigurationTarget.Global);
}

/** claudeCode.environmentVariables 사용자 설정을 기록한다. */
export async function writeUserEnvironmentSetting(variables: EnvironmentVariable[]): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(ENVIRONMENT_KEY, variables, vscode.ConfigurationTarget.Global);
}

/** 파일이 있는지 확인한다. */
export async function exists(file: string): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(vscode.Uri.file(file));
        return true;
    } catch {
        return false;
    }
}

/** 확장에 들어 있는 airlock-remote 정보를 읽는다. 없으면 undefined. */
export async function readBundledRemote(file: string): Promise<BundledRemote | undefined> {
    try {
        const info: unknown = JSON.parse(await readFile(file, TEXT_ENCODING));
        const version = (info as { version?: unknown }).version;
        return typeof version === 'string' ? { version } : undefined;
    } catch {
        return undefined;
    }
}

/** 원격의 airlock-remote 상태를 확인한다. 설치되지 않았거나 응답이 없으면 undefined. */
export async function pingRemote(): Promise<RemotePing | undefined> {
    try {
        const ping = await vscode.commands.executeCommand<RemotePing | undefined>(PING_COMMAND);
        return typeof ping?.version === 'string' ? ping : undefined;
    } catch {
        return undefined;
    }
}

/**
 * VSIX 를 설치한다. `Extensions: Install from VSIX...` 가 파일을 고른 뒤 실행하는 명령과 같다.
 * 원격 창에서 workspace 종류 확장의 VSIX 는 원격 VS Code Server 에 설치된다. 로컬 파일을 원격으로 올려 설치하므로 원격이 폐쇄망이어도 된다.
 * workbench.extensions.installExtension 에 VSIX URI 를 넘기면 원격 창에서 응답 없이 멈췄다 (VS Code 1.142.0 관측).
 * 설치가 끝나지 않으면 제한 시간 뒤 실패로 본다.
 */
export async function installVsix(file: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`installing ${file} did not finish within ${INSTALL_TIMEOUT_MS}ms`)), INSTALL_TIMEOUT_MS);
    });
    try {
        await Promise.race([vscode.commands.executeCommand(INSTALL_FROM_VSIX_COMMAND, [vscode.Uri.file(file)]), timeout]);
    } finally {
        clearTimeout(timer);
    }
}
