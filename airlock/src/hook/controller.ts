/**
 * CLI 훅 경계. shadow 프로젝트 설정의 HTTP 훅으로 받은 요청을 처리한다.
 *
 * - PreToolUse(airlock Edit/Write): 적용될 내용을 계산해 원격 파일과 나란히 diff 편집기로 보여준다.
 *   공식 확장의 권한 확인 창은 MCP 툴 입력을 JSON 으로만 보여주므로, 사용자는 이 diff 를 보고 승인한다.
 * - Stop: 마지막 응답의 파일 링크 중 원격에 있는 파일마다 대리 파일을 만들어, Claude 가 툴로 다루지 않은 파일의 링크도 열리게 한다.
 */

import { posix } from 'node:path';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import type { LinkPlaceholders } from '../link/controller';
import * as mcpAdapter from '../mcp/adapter';
import type { RemoteContext } from '../mcp/model';
import { applyEdit, resolveRemotePath } from '../mcp/service';
import type { HookPayload } from './model';
import { extractLinkedPaths, parseEditPreviewMode, PRE_TOOL_USE_PATH, shouldPreviewEdit, STOP_PATH } from './service';

/** 제안 내용을 보여주는 가상 문서 스킴. */
const PROPOSED_SCHEME = 'airlock-proposed';
/** 보관하는 제안 내용 수. 오래된 것부터 지운다. */
const MAX_PROPOSALS = 20;
const CONFIG_SECTION = 'airlock';
const EDIT_PREVIEW_KEY = 'editPreview';
const DIFF_COMMAND = 'vscode.diff';
const WRITE_TOOL_SUFFIX = '__Write';
const TEXT_ENCODING = 'utf8';

function stringField(input: Record<string, unknown> | undefined, key: string): string | undefined {
    const value = input?.[key];
    return typeof value === 'string' ? value : undefined;
}

export class HookHandler implements vscode.Disposable {
    private readonly proposals = new Map<string, string>();
    private readonly provider: vscode.Disposable;
    private sequence = 0;

    constructor(private readonly context: RemoteContext, private readonly links: LinkPlaceholders) {
        this.provider = vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, {
            provideTextDocumentContent: (uri) => this.proposals.get(uri.toString()) ?? '',
        });
    }

    dispose(): void {
        this.provider.dispose();
    }

    /** 훅 요청을 처리한다. 실패는 기록만 하고 세션에는 영향을 주지 않는다. */
    handle(path: string, payload: unknown): void {
        const hook = (typeof payload === 'object' && payload !== null ? payload : {}) as HookPayload;
        const task = path === PRE_TOOL_USE_PATH ? this.previewEdit(hook) : path === STOP_PATH ? this.prefetchLinks(hook) : undefined;
        task?.catch((err) => logger().warn(`hook ${path} failed: ${err}`));
    }

    /** 가상 문서로 보여줄 내용을 등록하고 URI 를 반환한다. */
    private propose(remotePath: string, text: string): vscode.Uri {
        const uri = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: remotePath, query: String(++this.sequence) });
        this.proposals.set(uri.toString(), text);
        if (this.proposals.size > MAX_PROPOSALS) {
            this.proposals.delete(this.proposals.keys().next().value as string);
        }
        return uri;
    }

    /** 승인 전 diff 를 띄운다. 툴이 실패할 입력(찾을 수 없는 문자열 등)이면 띄우지 않는다. */
    private async previewEdit(hook: HookPayload): Promise<void> {
        const setting = parseEditPreviewMode(vscode.workspace.getConfiguration(CONFIG_SECTION).get(EDIT_PREVIEW_KEY));
        const filePath = stringField(hook.tool_input, 'file_path');
        if (!shouldPreviewEdit(setting, hook.permission_mode) || filePath === undefined) {
            logger().info(`edit preview skipped setting=${setting} mode=${hook.permission_mode ?? '<unknown>'} file_path=${filePath ?? '<none>'}`);
            return;
        }
        const resolved = resolveRemotePath(filePath, this.context);
        if (!resolved.ok) {
            return;
        }
        const stat = await mcpAdapter.statRemoteIfExists(this.context, resolved.path);
        const original = stat ? Buffer.from(await mcpAdapter.readRemote(this.context, resolved.path)).toString(TEXT_ENCODING) : '';
        let proposed: string | undefined;
        if (hook.tool_name?.endsWith(WRITE_TOOL_SUFFIX)) {
            proposed = stringField(hook.tool_input, 'content');
        } else {
            const oldString = stringField(hook.tool_input, 'old_string') ?? '';
            const newString = stringField(hook.tool_input, 'new_string') ?? '';
            if (!stat) {
                proposed = oldString === '' ? newString : undefined;
            } else {
                const edited = applyEdit(original, oldString, newString, hook.tool_input?.replace_all === true);
                proposed = edited.ok ? edited.text : undefined;
            }
        }
        if (proposed === undefined) {
            logger().info(`edit preview skipped: the edit would fail path=${resolved.path}`);
            return;
        }
        const left = stat ? mcpAdapter.remoteUri(this.context, resolved.path) : this.propose(resolved.path, '');
        const title = `${posix.basename(resolved.path)} (proposed by Claude)`;
        await vscode.commands.executeCommand(DIFF_COMMAND, left, this.propose(resolved.path, proposed), title, { preview: true, preserveFocus: true });
        logger().info(`edit preview path=${resolved.path} mode=${hook.permission_mode ?? '<unknown>'}`);
    }

    /** 마지막 응답의 링크 중 원격에 있는 파일마다 대리 파일을 만든다. */
    private async prefetchLinks(hook: HookPayload): Promise<void> {
        if (typeof hook.last_assistant_message !== 'string') {
            return;
        }
        const paths = extractLinkedPaths(hook.last_assistant_message, this.context.remoteRoot);
        const stats = await Promise.all(paths.map((path) => mcpAdapter.statRemoteIfExists(this.context, path).catch(() => undefined)));
        const files = paths.filter((_, index) => stats[index] !== undefined && (stats[index] as vscode.FileStat).type & vscode.FileType.File);
        await this.links.record(files.map((path) => ({ path })));
        if (paths.length > 0) {
            logger().info(`link prefetch links=${paths.length} files=${files.length}`);
        }
    }
}
