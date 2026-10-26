/**
 * 설치·초기 설정의 OS/vscode 어댑터. wrapper 배치, 원격 확장 확인·설치를 담당한다.
 * 에이전트별 공식 확장 사용자 설정은 각 에이전트 폴더의 setup 도메인이 다룬다.
 */

import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import * as path from 'node:path';

import { inventoryCommand, PING_COMMAND } from 'airlock-common/remote';
import type { RemoteInventory, RemotePing } from 'airlock-common/remote';
import * as vscode from 'vscode';

import type { BundledRemote } from './model';
import { parseInventory } from './service';

const INSTALL_FROM_VSIX_COMMAND = 'workbench.extensions.command.installFromVSIX';
/** 설치된 확장을 ID 로 제거하는 VS Code 명령. 로컬·원격 확장 관리자를 함께 본다. */
const UNINSTALL_EXTENSION_COMMAND = 'workbench.extensions.uninstallExtension';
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
        throw new Error(`${previous} is still in use by a running session`);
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
        const info = JSON.parse(await readFile(file, TEXT_ENCODING)) as { version?: unknown; id?: unknown };
        if (typeof info.version !== 'string') {
            return undefined;
        }
        return typeof info.id === 'string' ? { version: info.version, id: info.id } : { version: info.version };
    } catch {
        return undefined;
    }
}

/**
 * 확장 ID 를 지정해 원격 airlock-remote 상태를 확인한다. 그 확장이 없거나(이전 버전 포함) 응답이 없으면 undefined.
 * 공용 ping 과 달리 다른 ID 의 airlock-remote 가 명령을 가로챌 수 없다.
 */
export async function inspectRemote(extensionId: string): Promise<RemoteInventory | undefined> {
    try {
        return parseInventory(await vscode.commands.executeCommand<unknown>(inventoryCommand(extensionId)));
    } catch {
        return undefined;
    }
}

/**
 * 설치된 확장을 ID 로 제거한다. 로컬과 원격에 설치된 확장을 모두 대상으로 하므로 원격 창에서는 원격 확장도 지울 수 있다.
 * 실행 중인 확장은 창을 다시 열어야 내려간다.
 */
export async function uninstallExtension(extensionId: string): Promise<void> {
    await vscode.commands.executeCommand(UNINSTALL_EXTENSION_COMMAND, extensionId);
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
