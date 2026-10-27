/**
 * Codex 창 경계. airlock 워크스페이스 창에서 원격 Codex 를 준비하고 exec-server 접속 정보를 Codex 세션 메타데이터에 채운다.
 *
 * 순서: 준비 중 메타데이터 기록(로컬 실행 방지) → 원격 airlock-remote 의 Codex 지원 확인 → 원격에 같은 버전 Codex 가 없으면
 * Marketplace 에서 원격 플랫폼용 VSIX 를 받아 번들만 묶어 올리고 설치 → exec-server 시작 → 접속 정보 기록.
 * 실패하면 메타데이터를 준비 중으로 둔다. wrapper 는 원격 환경을 등록하지 못하므로 Codex 가 로컬에서 명령을 실행하지 않는다.
 */

import { CODEX_PROTOCOL_VERSION } from 'airlock-common/codex';
import type { CodexRequest, CodexStatus, CodexTarget } from 'airlock-common/codex';
import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { currentRemotePing } from '../setup/controller';
import * as shadowAdapter from '../shadow/adapter';
import type { FolderRef } from '../shadow/model';
import { findRemoteRoot, planShadow } from '../shadow/service';
import { startCodexLinks } from './link/controller';
import * as adapter from './remote/adapter';
import { cachePaths, cacheRoot, downloadProgressText, marketplaceDownloadUrl, parseExtensionId, supportsCodex } from './remote/service';
import { writeCodexEndpoint, writePendingCodexSession } from './session/controller';
import { CODEX_EXTENSION_ID } from './session/service';

/** 원격 airlock-remote 가 막 설치·업데이트된 경우를 위해 Codex 지원을 다시 확인하는 횟수와 간격. */
const PING_ATTEMPTS = 10;
const PING_RETRY_MS = 2000;
const PROGRESS_TITLE = 'Airlock: preparing Codex on the remote host';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * airlock 창이 열리면 가장 먼저 호출한다. 이 창의 원격 폴더에 대해 준비 중 Codex 세션 메타데이터를 기록하고 원격 폴더를 반환한다.
 * 이전 창의 exec-server 와 포트 전달은 창을 다시 열면 끝나므로 이전 접속 정보를 지운다.
 * 채팅 파일 링크 대리 파일 감시도 시작한다.
 */
export async function prepareCodexWindow(context: vscode.ExtensionContext): Promise<FolderRef | undefined> {
    const remote = findRemoteRoot(shadowAdapter.currentFolders());
    if (remote) {
        context.subscriptions.push(startCodexLinks(context, planShadow(remote)));
        await writePendingCodexSession(context, remote);
    }
    return remote;
}

/** 원격 airlock-remote 가 Codex 계약을 지원할 때까지 기다린다. 끝내 지원하지 않으면 false. */
async function waitForCodexRemote(context: vscode.ExtensionContext): Promise<boolean> {
    for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt++) {
        if (supportsCodex(await currentRemotePing(context))) {
            return true;
        }
        if (attempt < PING_ATTEMPTS) {
            await delay(PING_RETRY_MS);
        }
    }
    return false;
}

/** 원격에 같은 버전의 Codex 번들을 올리고 설치한다. 로컬 캐시에 압축 파일이 있으면 다시 받지 않는다. 실패하면 예외를 던진다. */
async function provision(context: vscode.ExtensionContext, remote: FolderRef, codexRequest: CodexRequest, target: CodexTarget, uploadPath: string): Promise<void> {
    const log = logger();
    const id = parseExtensionId(CODEX_EXTENSION_ID);
    if (!id) {
        throw new Error(`invalid extension id ${CODEX_EXTENSION_ID}`);
    }
    const storage = shadowAdapter.storageRoot(context).fsPath;
    const paths = cachePaths(storage, codexRequest.extensionVersion, target);
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: PROGRESS_TITLE }, async (progress) => {
        await adapter.ensureDirectory(paths.dir);
        await adapter.removeOtherCacheVersions(cacheRoot(storage), codexRequest.extensionVersion);
        if (!(await adapter.fileExists(paths.archive))) {
            if (!(await adapter.fileExists(paths.vsix))) {
                const url = marketplaceDownloadUrl(id.publisher, id.name, codexRequest.extensionVersion, target);
                log.info(`downloading ${url} -> ${paths.vsix}`);
                let shown = '';
                try {
                    await adapter.download(url, paths.vsix, (received, total) => {
                        const text = downloadProgressText(received, total);
                        if (text !== shown) {
                            shown = text;
                            progress.report({ message: text });
                        }
                    });
                } catch (err) {
                    throw new Error(`${err}. If this PC cannot reach the Marketplace, save the ${target.vsixTarget} VSIX of ${CODEX_EXTENSION_ID} ${codexRequest.extensionVersion} as ${paths.vsix} and reload the window`);
                }
            }
            progress.report({ message: 'packing' });
            const count = await adapter.packBundle(paths.vsix, paths.archive, target);
            await adapter.removeFile(paths.vsix);
            log.info(`packed ${count} files into ${paths.archive}`);
        }
        progress.report({ message: 'uploading' });
        const started = Date.now();
        await adapter.uploadFile(paths.archive, remote.authority, uploadPath);
        log.info(`uploaded ${paths.archive} to ${uploadPath} ms=${Date.now() - started}`);
        progress.report({ message: 'installing' });
        const result = await adapter.remoteInstall(codexRequest);
        if (!result.ok) {
            throw new Error(result.error ?? 'install failed');
        }
    });
}

/** 원격 상태 응답을 확인한다. 문제가 있으면 오류 메시지를 반환한다. */
function statusProblem(status: CodexStatus | undefined): string | undefined {
    if (!status) {
        return 'Airlock Remote did not answer';
    }
    if (status.error !== undefined) {
        return status.error;
    }
    if (!status.target || status.uploadPath === undefined) {
        return `remote platform ${status.platform}-${status.arch} is not supported (Linux and macOS only)`;
    }
    return undefined;
}

/**
 * 원격 Codex 를 준비하고 exec-server 접속 정보를 기록한다. airlock-remote 설치·업데이트가 끝난 뒤 호출한다.
 * Codex 공식 확장이 로컬에 없으면 아무것도 하지 않는다.
 */
export async function startCodexWindow(context: vscode.ExtensionContext, remote: FolderRef): Promise<void> {
    const log = logger();
    const codex = vscode.extensions.getExtension(CODEX_EXTENSION_ID);
    if (!codex) {
        log.info(`${CODEX_EXTENSION_ID} is not running locally; remote Codex is not prepared`);
        return;
    }
    const codexRequest: CodexRequest = { version: CODEX_PROTOCOL_VERSION, extensionVersion: codex.packageJSON.version };
    try {
        if (!(await waitForCodexRemote(context))) {
            throw new Error('Airlock Remote on the remote host does not support Codex yet. Reload the window after it is updated');
        }
        const status = await adapter.remoteStatus(codexRequest);
        const problem = statusProblem(status);
        if (problem !== undefined || !status?.target || status.uploadPath === undefined) {
            throw new Error(problem);
        }
        if (!status.installed) {
            await provision(context, remote, codexRequest, status.target, status.uploadPath);
        }
        const endpoint = await adapter.remoteStart(codexRequest);
        if (!endpoint.ok || !endpoint.execServerUrl) {
            throw new Error(endpoint.error ?? 'exec-server did not start');
        }
        await writeCodexEndpoint(context, remote, endpoint);
    } catch (err) {
        log.error(`codex remote setup failed: ${err}`);
        void vscode.window.showErrorMessage(`Airlock: Codex could not be prepared on the remote host: ${err instanceof Error ? err.message : err}. Codex in this window cannot run commands until this is fixed.`);
    }
}
