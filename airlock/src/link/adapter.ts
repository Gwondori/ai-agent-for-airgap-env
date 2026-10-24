/**
 * 채팅 파일 링크 공용 vscode 어댑터. 편집기 탭 닫기, 선택 영역 읽기, 원격 파일 열기를 담당한다.
 */

import * as vscode from 'vscode';

import { REMOTE_SCHEME } from '../shadow/service';
import type { RemoteFileTarget } from './model';

/** 해당 문서를 보여주는 편집기 탭을 모두 닫는다. */
export async function closeTabs(uri: vscode.Uri): Promise<void> {
    const target = uri.toString();
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === target);
    if (tabs.length > 0) {
        await vscode.window.tabGroups.close(tabs);
    }
}

/** 해당 문서를 보여주는 편집기의 현재 선택 영역. 편집기가 없으면 undefined. */
export function currentSelection(uri: vscode.Uri): vscode.Selection | undefined {
    const target = uri.toString();
    return vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === target)?.selection;
}

/** 원격 파일을 지정한 선택 영역으로 연다. */
export async function openRemoteFile(target: RemoteFileTarget, selection: vscode.Selection | undefined): Promise<void> {
    const uri = vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: target.remoteAuthority, path: target.remotePath });
    await vscode.window.showTextDocument(uri, { selection, preview: true });
}
