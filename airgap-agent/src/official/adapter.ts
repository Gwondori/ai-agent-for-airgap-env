/**
 * 공식 에이전트 확장 원격 설치의 vscode 어댑터.
 */

import * as vscode from 'vscode';

const INSTALL_EXTENSION_COMMAND = 'workbench.extensions.installExtension';
/** VS Code 가 사용자 취소를 알릴 때 쓰는 오류 이름. */
const CANCELED_ERROR_NAME = 'Canceled';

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
