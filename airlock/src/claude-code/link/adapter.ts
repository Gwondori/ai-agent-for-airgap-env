/**
 * Claude Code 채팅 파일 링크의 vscode 어댑터. 대리 파일 기록과 설정 읽기를 담당한다. 편집기 탭 처리는 공용 link 어댑터에 있다.
 */

import * as vscode from 'vscode';

const CONFIG_SECTION = 'airlock';
const PLACEHOLDERS_KEY = 'linkPlaceholders';
const TEXT_ENCODING = 'utf8';

/** airlock.linkPlaceholders 설정. */
export function placeholdersEnabled(): boolean {
    return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>(PLACEHOLDERS_KEY, true);
}

/**
 * 대리 파일을 기록한다. 이미 같은 크기 이상이면 그대로 둔다. 상위 디렉터리가 없으면 만든다.
 * 기록했으면 true 를 반환한다.
 */
export async function writePlaceholder(uri: vscode.Uri, text: string): Promise<boolean> {
    const bytes = Buffer.from(text, TEXT_ENCODING);
    try {
        if ((await vscode.workspace.fs.stat(uri)).size >= bytes.length) {
            return false;
        }
    } catch {
        // 파일이 없으면 새로 기록한다.
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
    await vscode.workspace.fs.writeFile(uri, bytes);
    return true;
}
