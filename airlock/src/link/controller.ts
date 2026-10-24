/**
 * 채팅 파일 링크 공용 경계. 원격 파일을 대신하는 로컬 대리 파일이 편집기에 열리면(채팅 링크 클릭, 탐색기 등)
 * 같은 선택 영역으로 원격 파일을 열고 대리 파일 탭을 닫는다. 어떤 파일이 대리 파일인지는 에이전트별 판별 함수가 정한다.
 *
 * 공식 확장은 링크를 연 뒤 줄 위치를 선택하므로, 선택이 반영될 때까지 잠시 기다렸다가 원격 파일을 연다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import * as adapter from './adapter';
import type { RemoteFileTarget } from './model';

/** 대리 파일이 열린 뒤 공식 확장이 줄 위치를 선택할 때까지 기다리는 시간. */
const SELECTION_SETTLE_MS = 250;

/** 열린 문서가 대리 파일이면 그 원격 파일을, 아니면 undefined 를 반환한다. */
export type PlaceholderResolver = (document: vscode.TextDocument) => RemoteFileTarget | undefined;

export class PlaceholderRedirect implements vscode.Disposable {
    private readonly redirecting = new Set<string>();
    private readonly subscription: vscode.Disposable;

    constructor(private readonly resolve: PlaceholderResolver) {
        this.subscription = vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor) {
                void this.redirect(editor.document);
            }
        });
    }

    dispose(): void {
        this.subscription.dispose();
    }

    /** 열린 문서가 대리 파일이면 원격 파일을 같은 선택 영역으로 열고 대리 파일 탭을 닫는다. */
    private async redirect(document: vscode.TextDocument): Promise<void> {
        const key = document.uri.toString();
        if (this.redirecting.has(key)) {
            return;
        }
        const target = this.resolve(document);
        if (!target) {
            return;
        }
        this.redirecting.add(key);
        try {
            await new Promise((resolve) => setTimeout(resolve, SELECTION_SETTLE_MS));
            const selection = adapter.currentSelection(document.uri);
            await adapter.openRemoteFile(target, selection);
            await adapter.closeTabs(document.uri);
            logger().info(`link opened remotely path=${target.remotePath} line=${selection ? selection.start.line + 1 : '<none>'}`);
        } catch (err) {
            logger().warn(`link redirect failed path=${target.remotePath}: ${err}`);
            void vscode.window.showWarningMessage(`Airlock: could not open ${target.remotePath} on the remote host.`);
        } finally {
            this.redirecting.delete(key);
        }
    }
}
