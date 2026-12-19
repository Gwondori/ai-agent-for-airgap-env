/*
 * 확장 관리 공용 함수. 여러 도메인이 VS Code 확장 관리자를 같은 방식으로 호출하도록 한곳에 둔다.
 */

import * as vscode from 'vscode';

/** 설치된 확장을 ID 로 제거하는 VS Code 명령. 로컬·원격 확장 관리자를 함께 본다. */
const UNINSTALL_EXTENSION_COMMAND = 'workbench.extensions.uninstallExtension';

/**
 * 설치된 확장을 ID 로 제거한다. 로컬과 원격에 설치된 확장을 모두 대상으로 하므로 원격 창에서는 원격 확장도 지울 수 있다.
 * 실행 중인 확장은 창을 다시 열어야 내려간다. 제거하면 VS Code 가 그 확장의 저장소(globalStorage)를 지운다.
 */
export async function uninstallExtension(extensionId: string): Promise<void> {
    await vscode.commands.executeCommand(UNINSTALL_EXTENSION_COMMAND, extensionId);
}
