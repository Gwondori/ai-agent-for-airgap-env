/**
 * Codex 세션 파일 경계. shadow 옆의 Codex 세션 메타데이터(airlock-codex-wrapper 용)를 기록한다.
 *
 * 메타데이터가 없으면 wrapper 가 airlock 세션을 알아보지 못해 Codex 가 shadow 에서 로컬로 명령을 실행한다(관측).
 * 그래서 attach 와 창 열림 때 원격 준비보다 먼저 준비 중 상태를 기록하고, exec-server 가 뜨면 접속 정보를 채운다.
 * 창을 다시 열면 이전 창의 exec-server 와 포트 전달은 끝나므로 이전 접속 정보는 쓰지 않는다.
 */

import { chmod } from 'node:fs/promises';

import type { CodexEndpoint } from 'airlock-common/codex';
import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import * as shadowAdapter from '../../shadow/adapter';
import type { AgentSession } from '../../shadow/controller';
import { shadowUriFor } from '../../shadow/controller';
import type { FolderRef, ShadowPlan } from '../../shadow/model';
import { planShadow } from '../../shadow/service';
import { buildCodexSessionMetadata, CODEX_EXTENSION_ID, codexMetadataFileName } from './service';

/** 접속 토큰이 들어 있으므로 본인만 읽고 쓰게 한다. Windows 는 적용하지 않는다. */
const PRIVATE_FILE_MODE = 0o600;
const WINDOWS_PLATFORM = 'win32';

/** Codex 세션 메타데이터 URI. */
export function codexMetadataUriFor(context: vscode.ExtensionContext, plan: ShadowPlan): vscode.Uri {
    return vscode.Uri.joinPath(shadowAdapter.shadowsRoot(context), codexMetadataFileName(plan.dirName));
}

/** 메타데이터를 기록한다. 내용이 같으면 그대로 두고, 기록했으면 권한을 줄인다. 권한 변경 실패는 기록만 한다. */
async function writeMetadata(uri: vscode.Uri, metadata: object): Promise<boolean> {
    const changed = await shadowAdapter.writeJsonIfChanged(uri, metadata);
    if (changed && process.platform !== WINDOWS_PLATFORM) {
        await chmod(uri.fsPath, PRIVATE_FILE_MODE).catch((err) => logger().warn(`could not restrict ${uri.fsPath}: ${err}`));
    }
    return changed;
}

/** 준비 중 상태의 Codex 세션 메타데이터를 기록한다. wrapper 는 접속 정보가 채워질 때까지 기다린다. */
export async function writePendingCodexSession(context: vscode.ExtensionContext, remote: FolderRef): Promise<void> {
    const plan = planShadow(remote);
    const uri = codexMetadataUriFor(context, plan);
    if (await writeMetadata(uri, buildCodexSessionMetadata(plan, shadowUriFor(context, plan).fsPath))) {
        logger().info(`codex session pending metadata=${uri.fsPath}`);
    }
}

/** exec-server 접속 정보를 Codex 세션 메타데이터에 채운다. */
export async function writeCodexEndpoint(context: vscode.ExtensionContext, remote: FolderRef, endpoint: CodexEndpoint): Promise<void> {
    const plan = planShadow(remote);
    const uri = codexMetadataUriFor(context, plan);
    await writeMetadata(uri, buildCodexSessionMetadata(plan, shadowUriFor(context, plan).fsPath, endpoint.execServerUrl, endpoint.authBearerToken));
    logger().info(`codex session ready url=${endpoint.execServerUrl} metadata=${uri.fsPath}`);
}

/** 공용 attach 에 넘기는 Codex 세션 준비. */
export const codexSession: AgentSession = {
    extensionId: CODEX_EXTENSION_ID,
    writeSessionFiles: writePendingCodexSession,
};
