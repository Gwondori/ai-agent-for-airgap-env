/**
 * Codex 채팅 파일 링크 경계. airlock-codex-wrapper 가 만든 대리 파일(shadow 옆 디렉터리)이 편집기에 열리면
 * 공용 PlaceholderRedirect 가 첫 줄의 원격 경로로 같은 줄 위치의 원격 파일을 연다.
 */

import * as vscode from 'vscode';

import { PlaceholderRedirect } from '../../link/controller';
import type { RemoteFileTarget } from '../../link/model';
import * as shadowAdapter from '../../shadow/adapter';
import type { ShadowPlan } from '../../shadow/model';
import { isUnderDirectory } from '../../shadow/service';
import { codexLinkDirName, parsePlaceholderHeader } from './service';

const FILE_SCHEME = 'file';
const HEADER_LINE = 0;

/** 이 창의 Codex 대리 파일 감시를 시작한다. */
export function startCodexLinks(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Disposable {
    const linkDir = vscode.Uri.joinPath(shadowAdapter.shadowsRoot(context), codexLinkDirName(plan.dirName)).fsPath;
    return new PlaceholderRedirect((document) => remoteTarget(document, linkDir, plan.remoteAuthority));
}

/** 열린 문서가 대리 파일이면 첫 줄에 적힌 원격 파일을 반환한다. */
function remoteTarget(document: vscode.TextDocument, linkDir: string, remoteAuthority: string): RemoteFileTarget | undefined {
    if (document.uri.scheme !== FILE_SCHEME || !isUnderDirectory(document.uri.fsPath, linkDir) || document.lineCount === 0) {
        return undefined;
    }
    const remotePath = parsePlaceholderHeader(document.lineAt(HEADER_LINE).text);
    return remotePath === undefined ? undefined : { remoteAuthority, remotePath };
}
