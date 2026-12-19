/**
 * 원격 확장 설치의 vscode 어댑터. 원격 확장 상태 확인, VSIX 설치, 확장 제거를 담당한다.
 */

import { readFile } from 'node:fs/promises';

import { inventoryCommand, PING_COMMAND } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import type { BundledRemote } from './model';
import { parseBundledRemote, parseInventory } from './service';

const INSTALL_FROM_VSIX_COMMAND = 'workbench.extensions.command.installFromVSIX';
/** VSIX 설치를 기다리는 최대 시간. 원격으로 파일을 올리는 시간을 포함한다. */
const INSTALL_TIMEOUT_MS = 120_000;
const TEXT_ENCODING = 'utf8';

/** 파일이 있는지 확인한다. */
export async function exists(file: string): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(vscode.Uri.file(file));
        return true;
    } catch {
        return false;
    }
}

/** 확장 패키지에 들어 있는 원격 확장 정보를 읽는다. 없으면 undefined. */
export async function readBundledRemote(file: string): Promise<BundledRemote | undefined> {
    try {
        return parseBundledRemote(JSON.parse(await readFile(file, TEXT_ENCODING)));
    } catch {
        return undefined;
    }
}

/**
 * 확장 ID 를 지정해 원격 확장 상태를 확인한다. 그 확장이 없거나 응답이 없으면 undefined.
 * 공용 ping 과 달리 다른 ID 의 원격 확장이 명령을 가로챌 수 없다.
 */
export async function inspectRemote(extensionId: string): Promise<RemoteInventory | undefined> {
    try {
        return parseInventory(await vscode.commands.executeCommand<unknown>(inventoryCommand(extensionId)));
    } catch {
        return undefined;
    }
}

/** 원격 확장 상태를 공용 명령으로 확인한다. 설치되지 않았거나 응답이 없으면 undefined. */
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
