/**
 * Claude Code 채팅 파일 링크 경계. 프록시 툴이 다룬 원격 파일마다 shadow 에 대리 파일을 만든다.
 * 대리 파일이 편집기에 열리면(채팅 링크 클릭, 탐색기 등) 공용 PlaceholderRedirect 가 같은 줄 위치의 원격 파일로 바꿔 연다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { PlaceholderRedirect } from '../../link/controller';
import type { RemoteFileTarget } from '../../link/model';
import type { RemoteContext } from '../mcp/model';
import { resolveRemotePath } from '../mcp/service';
import { isUnderDirectory } from '../../shadow/service';
import * as adapter from './adapter';
import type { RemoteFileHint } from './model';
import { placeholderRelativePath, placeholderText } from './service';

const FILE_SCHEME = 'file';

export class LinkPlaceholders implements vscode.Disposable {
    private readonly written = new Set<string>();
    private readonly redirect: PlaceholderRedirect;

    constructor(private readonly context: RemoteContext, private readonly shadowUri: vscode.Uri) {
        this.redirect = new PlaceholderRedirect((document) => this.remoteTarget(document.uri));
    }

    dispose(): void {
        this.redirect.dispose();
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

    /** 열린 문서가 shadow 안의 대리 파일이면 대응하는 원격 파일을 반환한다. */
    private remoteTarget(uri: vscode.Uri): RemoteFileTarget | undefined {
        if (uri.scheme !== FILE_SCHEME || !isUnderDirectory(uri.fsPath, this.context.shadowPath)) {
            return undefined;
        }
        const resolved = resolveRemotePath(uri.fsPath, this.context);
        if (!resolved.ok || placeholderRelativePath(resolved.path, this.context.remoteRoot) === undefined) {
            return undefined;
        }
        return { remoteAuthority: this.context.remoteAuthority, remotePath: resolved.path };
    }
}
