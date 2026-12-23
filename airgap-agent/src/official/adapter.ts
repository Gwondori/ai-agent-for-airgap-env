/**
 * 공식 에이전트 확장 원격 설치의 vscode 어댑터. 설치 명령과, 쓰지 않기로 한 확장 기록을 다룬다.
 */

import * as vscode from 'vscode';

import { syncGlobalState } from '../core/sync';

const INSTALL_EXTENSION_COMMAND = 'workbench.extensions.installExtension';
/** VS Code 가 사용자 취소를 알릴 때 쓰는 오류 이름. */
const CANCELED_ERROR_NAME = 'Canceled';
/** 쓰지 않기로 한 공식 확장 ID(소문자). 다른 PC 에서도 같게 보도록 설정 동기화에 넣는다. */
const NOT_USED_STATE = 'airgapAgent.official.notUsed';

/** 쓰지 않기로 한 확장 기록을 설정 동기화에 넣는다. */
export function syncOfficialState(context: vscode.ExtensionContext): void {
    syncGlobalState(context, [NOT_USED_STATE]);
}

/** 쓰지 않기로 한 공식 확장 ID 목록. */
export function notUsedExtensions(context: vscode.ExtensionContext): string[] {
    const value = context.globalState.get<unknown>(NOT_USED_STATE);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export async function saveNotUsedExtensions(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
    await context.globalState.update(NOT_USED_STATE, ids);
}

/**
 * Marketplace 에서 확장을 설치한다. 확장 보기의 설치 버튼과 같은 설치 경로를 쓴다.
 * 원격 창에서 workspace 종류 확장은 원격 VS Code Server 에 설치된다. PC 에만 설치되어 있어도 원격에 설치한다.
 * 원격 서버가 Marketplace 에 닿지 못하면 VS Code 가 PC 에서 받아 원격에 올려 설치한다.
 * 원격에 있는데 꺼져 있으면 enable 로 켠다(VS Code 1.151 코드 확인).
 */
export async function installFromMarketplace(id: string): Promise<void> {
    await vscode.commands.executeCommand(INSTALL_EXTENSION_COMMAND, id, { enable: true });
}

/** 사용자가 취소해 난 오류인지. */
export function isCanceled(err: unknown): boolean {
    return err instanceof vscode.CancellationError || (err instanceof Error && (err.name === CANCELED_ERROR_NAME || err.message === CANCELED_ERROR_NAME));
}
