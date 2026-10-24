/**
 * 채팅 파일 링크 경계. 프록시 툴이 다룬 원격 파일마다 shadow 에 대리 파일을 만들고,
 * 대리 파일이 편집기에 열리면(채팅 링크 클릭, 탐색기 등) 같은 줄 위치의 원격 파일로 바꿔 연다.
 *
 * 공식 확장은 링크를 연 뒤 줄 위치를 선택하므로, 선택이 반영될 때까지 잠시 기다렸다가 원격 파일을 연다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { remoteUri } from '../mcp/adapter';
import type { RemoteContext } from '../mcp/model';
import { resolveRemotePath } from '../mcp/service';
import { isUnderDirectory } from '../../shadow/service';
import * as adapter from './adapter';
import type { RemoteFileHint } from './model';
import { placeholderRelativePath, placeholderText } from './service';

/** 대리 파일이 열린 뒤 공식 확장이 줄 위치를 선택할 때까지 기다리는 시간. */
const SELECTION_SETTLE_MS = 250;
const FILE_SCHEME = 'file';

export class LinkPlaceholders implements vscode.Disposable {
    private readonly written = new Set<string>();
    private readonly redirecting = new Set<string>();
    private readonly subscription: vscode.Disposable;

    constructor(private readonly context: RemoteContext, private readonly shadowUri: vscode.Uri) {
        this.subscription = vscode.window.onDidChangeActiveTextEditor((editor) => {
            if (editor) {
                void this.redirect(editor.document.uri);
            }
        });
    }

    dispose(): void {
        this.subscription.dispose();
    }

    /** 원격 파일들의 대리 파일을 만든다. 실패는 기록만 하고 툴 결과에는 영향을 주지 않는다. */
    async record(hints: readonly RemoteFileHint[]): Promise<void> {
        if (!adapter.placeholdersEnabled()) {
            return;
        }
        for (const hint of hints) {
            const rel = placeholderRelativePath(hint.path, this.context.remoteRoot);
            // 줄 수를 모르는 파일은 한 번 만들면 다시 확인하지 않는다. 줄 수를 알면 더 긴 대리 파일로 늘릴 수 있다.
            if (rel === undefined || (hint.lines === undefined && this.written.has(rel))) {
                continue;
            }
            try {
                await adapter.writePlaceholder(vscode.Uri.joinPath(this.shadowUri, ...rel.split('/')), placeholderText(hint.path, hint.lines));
                this.written.add(rel);
            } catch (err) {
                logger().warn(`placeholder for ${hint.path} not written: ${err}`);
            }
        }
    }

    /** 열린 문서가 대리 파일이면 원격 파일을 같은 선택 영역으로 열고 대리 파일 탭을 닫는다. */
    private async redirect(uri: vscode.Uri): Promise<void> {
        if (uri.scheme !== FILE_SCHEME || !isUnderDirectory(uri.fsPath, this.context.shadowPath) || this.redirecting.has(uri.toString())) {
            return;
        }
        const resolved = resolveRemotePath(uri.fsPath, this.context);
        if (!resolved.ok || placeholderRelativePath(resolved.path, this.context.remoteRoot) === undefined) {
            return;
        }
        this.redirecting.add(uri.toString());
        try {
            await new Promise((resolve) => setTimeout(resolve, SELECTION_SETTLE_MS));
            const selection = adapter.currentSelection(uri);
            await vscode.window.showTextDocument(remoteUri(this.context, resolved.path), { selection, preview: true });
            await adapter.closeTabs(uri);
            logger().info(`link opened remotely path=${resolved.path} line=${selection ? selection.start.line + 1 : '<none>'}`);
        } catch (err) {
            logger().warn(`link redirect failed path=${resolved.path}: ${err}`);
            void vscode.window.showWarningMessage(`Airlock: could not open ${resolved.path} on the remote host.`);
        } finally {
            this.redirecting.delete(uri.toString());
        }
    }
}
