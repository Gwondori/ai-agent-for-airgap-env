/**
 * Codex 대화 기록 이전 경계. PC 의 Codex 홈에 남은 옛 Airlock 대화를 찾고, 원격 창에서 원격 Codex 홈으로 옮긴다.
 *
 * 옮기는 순서: 대화마다 읽기 → (Windows 대화면) shadow 경로 값을 원격 경로로 바꾸기 → 원격 Codex 홈의 같은 상대경로에
 * 임시 이름으로 쓰고 이름 바꾸기 → 원격에서 다시 읽어 해시 비교. 그 뒤 원격 확장이 수정 시각을 되돌리고 원격 Codex 색인에 넣는다.
 * 원격 색인에서 확인했고 그사이 바뀌지 않은 대화만 PC 에서 지운다. 공식 확장은 대화 목록을 색인에서만 읽기 때문이다.
 * 원격에 다른 내용의 같은 대화가 있으면 덮어쓰지 않고 PC 에 남긴다. 실패한 대화는 남겨 두고 다시 시도하면 이어서 옮긴다.
 */

import * as path from 'node:path';

import type { CodexIndexThread } from 'airgap-agent-common/codex';
import type { AppServerClient } from 'airgap-agent-common/codex-app-server';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import * as shared from '../../core/migration/adapter';
import type { FileOutcome, MigrationFile, MigrationProgress, MigrationResult, MoveOptions } from '../../core/migration/model';
import { backupSegments, contentDigest, isSafeToDelete, isSettled, isUnchanged, recordFinished, summarizeOutcomes } from '../../core/migration/service';
import { hostLabel } from '../../core/remote';
import type { LegacySession } from '../../legacy/model';
import * as adapter from './adapter';
import type { CodexConversations, CodexThread, RolloutHeader } from './model';
import { groupThreads, isCompressed, remoteRolloutPath, rewriteShadowPaths, rolloutVariants, threadFiles, threadIdFromFileName, uncompressedName } from './service';

/** 끝난 이전 기록 파일. */
const FINISHED_FILE = 'codex-migration.json';
const NO_CODEX_MESSAGE = 'Codex is not installed on the remote host. Install the Codex extension there first; it is needed to list the moved chats. Then try again.';

/** PC 에 남은 Codex 대화 묶음 하나와 상태. */
export interface FoundCodexConversations {
    conversations: CodexConversations;
    /** 이미 끝난 이전에서 일부러 남긴 대화만 있다. 할 일로 보지 않는다. */
    settled: boolean;
}

/** 대화 하나를 옮긴 결과. */
interface ThreadOutcome {
    thread: CodexThread;
    outcome: FileOutcome;
    /** 읽기 직전의 상태. 지우기 직전에 다시 비교한다. */
    before?: MigrationFile;
    /** 원격에 있는 파일의 Codex 홈 기준 상대경로. 이번에 올렸으면 uploaded 가 true. */
    remotePath?: string;
    uploaded?: boolean;
}

/** 옮긴 대화를 PC 에서 지울 때 로컬 Codex CLI 를 찾고 실행하는 데 필요한 값. */
export interface LocalCodexOptions {
    /** 이 확장이 설치된 확장 설치 폴더. 원격 창에서는 여기서 로컬 공식 Codex 확장을 찾는다. */
    extensionsDir: string;
    /** app-server 에 알릴 이 확장의 버전. */
    clientVersion: string;
}

/** 머리말 캐시 항목. 같은 크기·수정 시각이면 다시 읽지 않는다. */
interface CachedHeader {
    size: number;
    mtimeMs: number;
    header: RolloutHeader;
}

export class CodexMigration {
    private readonly headers = new Map<string, CachedHeader>();

    constructor(private readonly storageDir: string, private readonly sessions: () => Promise<LegacySession[]>, private readonly localCodex: LocalCodexOptions) {}

    /** 모든 로컬 Codex 홈에서 옛 Airlock 대화를 찾아 원격 폴더별로 묶는다. */
    async findLocal(): Promise<FoundCodexConversations[]> {
        const found: { codexHome: string; shadowKey: string; thread: CodexThread }[] = [];
        const seen = new Set<string>();
        for (const codexHome of adapter.localCodexHomes()) {
            const names = await adapter.readThreadNames(codexHome);
            for (const file of await adapter.listRollouts(codexHome)) {
                const local = adapter.localPath(codexHome, file.relativePath);
                if (seen.has(local)) {
                    continue;
                }
                seen.add(local);
                const header = await this.header(local, file);
                const threadId = header.threadId ?? threadIdFromFileName(path.basename(local));
                if (!header.shadowKey || !threadId) {
                    continue;
                }
                found.push({ codexHome, shadowKey: header.shadowKey, thread: { threadId, file, name: names.get(threadId) } });
            }
        }
        const finished = await shared.readFinished(this.finishedFile());
        return groupThreads(found, await this.sessions()).map((conversations) => ({ conversations, settled: isSettled(threadFiles(conversations), finished.find((entry) => entry.id === conversations.id)) }));
    }

    /**
     * 대화 묶음 하나를 원격 폴더(folder: 이 창의 원격 워크스페이스 폴더 URI)의 원격 Codex 홈으로 옮긴다.
     * 원격에 공식 Codex 확장이 없거나 다른 창이 같은 묶음을 옮기는 중이면 아무것도 옮기지 않고 예외를 던진다.
     */
    async move(conversations: CodexConversations, folder: vscode.Uri, onProgress: (progress: MigrationProgress) => void, options: MoveOptions = {}): Promise<MigrationResult> {
        const log = logger();
        const lock = shared.lockFile(this.storageDir, conversations.id);
        if (!(await shared.acquireLock(lock))) {
            throw new Error('These chats are being moved in another window.');
        }
        try {
            const location = await adapter.remoteCodexLocation();
            if (!location.cliPath) {
                throw new Error(NO_CODEX_MESSAGE);
            }
            log.info(`moving ${conversations.threads.length} Codex chat(s) (${conversations.totalBytes} bytes) from ${conversations.codexHome} to ${folder.authority}:${location.codexHome} for ${folder.path}`);
            const outcomes: ThreadOutcome[] = [];
            let doneBytes = 0;
            for (const thread of conversations.threads) {
                outcomes.push(await this.moveThread(conversations, thread, folder, location.codexHome));
                doneBytes += thread.file.size;
                onProgress({ doneBytes, totalBytes: conversations.totalBytes });
            }
            const indexed = await this.index(outcomes, folder, location.codexHome);
            const backupDir = options.backupRoot ? path.join(options.backupRoot, ...backupSegments(hostLabel(folder.authority), folder.path, 'codex')) : undefined;
            const settled = await this.deleteLocalCopies(conversations.codexHome, indexed, backupDir);
            const result = summarizeOutcomes(settled.map((item) => ({ relativePath: item.thread.file.relativePath, outcome: item.outcome })));
            log.info(`moved ${result.moved} Codex chat(s); kept ${result.kept.length}; failed ${result.failed.length}`);
            if (result.failed.length === 0) {
                const list = await shared.readFinished(this.finishedFile());
                await shared.writeFinished(this.finishedFile(), recordFinished(list, { id: conversations.id, finishedAt: Date.now(), kept: result.kept }));
            }
            return result;
        } finally {
            await shared.releaseLock(lock);
        }
    }

    /** 대화 파일 머리말. 크기·수정 시각이 같으면 앞서 읽은 결과를 쓴다. 읽지 못하면 옛 Airlock 대화가 아닌 것으로 본다. */
    private async header(local: string, file: MigrationFile): Promise<RolloutHeader> {
        const cached = this.headers.get(local);
        if (cached && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
            return cached.header;
        }
        let header: RolloutHeader;
        try {
            header = await adapter.readRolloutHeader(local);
        } catch (err) {
            logger().warn(`could not read ${local}: ${err}`);
            header = { threadId: undefined, shadowKey: undefined, done: true };
        }
        this.headers.set(local, { size: file.size, mtimeMs: file.mtimeMs, header });
        return header;
    }

    /**
     * 대화 하나를 올리고 결과를 반환한다. 내용 비교는 압축을 푼 내용으로 한다(원격 Codex 가 이어 가면 압축을 풀어 다시 쓴다).
     * shadow 경로를 바꿨으면 압축을 푼 채로, 아니면 원래 파일을 그대로 올린다.
     */
    private async moveThread(conversations: CodexConversations, thread: CodexThread, folder: vscode.Uri, remoteHome: string): Promise<ThreadOutcome> {
        const log = logger();
        const local = adapter.localPath(conversations.codexHome, thread.file.relativePath);
        const stat = await shared.statFile(local);
        if (!stat) {
            return { thread, outcome: 'changed' };
        }
        const before: MigrationFile = { relativePath: thread.file.relativePath, ...stat };
        try {
            const original = await adapter.readLocalFile(local);
            const content = isCompressed(thread.file.relativePath) ? adapter.decompress(original) : original;
            const rewritten = rewriteShadowPaths(content, conversations.shadowKey, folder.path);
            const upload = rewritten.replaced > 0 ? { bytes: rewritten.bytes, relativePath: uncompressedName(thread.file.relativePath) } : { bytes: original, relativePath: thread.file.relativePath };
            if (rewritten.replaced > 0) {
                log.info(`rewrote ${rewritten.replaced} shadow path(s) in ${thread.file.relativePath}`);
            }
            const contentHash = contentDigest(rewritten.bytes);
            const existing = await this.findRemote(folder, remoteHome, upload.relativePath, contentHash);
            if (existing) {
                return { thread, before, ...existing };
            }
            const uri = folder.with({ path: remoteRolloutPath(remoteHome, upload.relativePath) });
            if (!(await shared.createRemoteFile(uri, upload.bytes))) {
                return { thread, before, ...((await this.findRemote(folder, remoteHome, upload.relativePath, contentHash)) ?? { outcome: 'conflict' }) };
            }
            const readBack = await shared.readRemoteFile(uri);
            if (!readBack || contentDigest(readBack) !== contentDigest(upload.bytes)) {
                log.warn(`verification failed for ${upload.relativePath}`);
                return { thread, before, outcome: 'failed' };
            }
            return { thread, before, outcome: 'moved', remotePath: upload.relativePath, uploaded: true };
        } catch (err) {
            log.warn(`could not move ${thread.file.relativePath}: ${err}`);
            return { thread, before, outcome: 'failed' };
        }
    }

    /** 원격에 같은 대화 파일(압축한 것이나 푼 것)이 있으면 내용이 같은지 본다. 없으면 undefined. */
    private async findRemote(folder: vscode.Uri, remoteHome: string, relativePath: string, contentHash: string): Promise<Pick<ThreadOutcome, 'outcome' | 'remotePath'> | undefined> {
        for (const variant of rolloutVariants(relativePath)) {
            const existing = await shared.readRemoteFile(folder.with({ path: remoteRolloutPath(remoteHome, variant) }));
            if (!existing) {
                continue;
            }
            let content: Uint8Array;
            try {
                content = isCompressed(variant) ? adapter.decompress(existing) : existing;
            } catch {
                return { outcome: 'conflict' };
            }
            return contentDigest(content) === contentHash ? { outcome: 'present', remotePath: variant } : { outcome: 'conflict' };
        }
        return undefined;
    }

    /**
     * 원격에 있는 대화(moved, present)를 원격 Codex 색인에 넣는다. 색인에서 확인하지 못한 대화는 failed 로 바꿔 PC 에 남긴다.
     * 원격에 같은 ID 의 다른 대화가 있어 색인하지 못했으면 이번에 올린 파일을 지우고 conflict 로 남긴다.
     */
    private async index(outcomes: ThreadOutcome[], folder: vscode.Uri, remoteHome: string): Promise<ThreadOutcome[]> {
        const targets: CodexIndexThread[] = outcomes.filter((item) => isSafeToDelete(item.outcome) && item.remotePath && item.before).map((item) => ({
            threadId: item.thread.threadId,
            relativePath: item.remotePath as string,
            mtimeMs: (item.before as MigrationFile).mtimeMs,
            ...(item.thread.name ? { name: item.thread.name } : {}),
        }));
        if (targets.length === 0) {
            return outcomes.map((item) => (isSafeToDelete(item.outcome) ? { ...item, outcome: 'failed' } : item));
        }
        const results = await adapter.remoteCodexIndex(targets);
        const updated: ThreadOutcome[] = [];
        for (const item of outcomes) {
            if (!isSafeToDelete(item.outcome)) {
                updated.push(item);
                continue;
            }
            const result = results.get(item.thread.threadId);
            if (result?.indexed) {
                updated.push(item);
            } else if (result?.existingPath) {
                if (item.uploaded && item.remotePath) {
                    await vscode.workspace.fs.delete(folder.with({ path: remoteRolloutPath(remoteHome, item.remotePath) })).then(undefined, () => undefined);
                }
                updated.push({ ...item, outcome: 'conflict' });
            } else {
                updated.push({ ...item, outcome: 'failed' });
            }
        }
        return updated;
    }

    /**
     * 원격 색인에서 확인한 대화를 PC 에서 지운다. 읽은 뒤 바뀐 파일은 지우지 않고 changed 로 바꾼다.
     * 로컬 Codex CLI 가 있으면 thread/delete 로 지워 로컬 Codex 색인과 이름 기록도 함께 정리한다. 파일만 지우면 로컬 Codex 목록에 열리지 않는 대화가 남는다.
     * backupDir 가 있으면 지우기 전에 그 아래로 복사해 확인한다. 복사하지 못한 대화는 지우지 않고 failed 로 바꾼다.
     */
    private async deleteLocalCopies(codexHome: string, outcomes: ThreadOutcome[], backupDir: string | undefined): Promise<ThreadOutcome[]> {
        const log = logger();
        const client = outcomes.some((item) => isSafeToDelete(item.outcome)) ? await this.openLocalCodex(codexHome) : undefined;
        const result: ThreadOutcome[] = [];
        let unlisted = 0;
        try {
            for (const item of outcomes) {
                if (!isSafeToDelete(item.outcome)) {
                    result.push(item);
                    continue;
                }
                const local = adapter.localPath(codexHome, item.thread.file.relativePath);
                if (!isUnchanged(item.before ?? item.thread.file, await shared.statFile(local))) {
                    result.push({ ...item, outcome: 'changed' });
                    continue;
                }
                try {
                    if (backupDir) {
                        await shared.backupLocalFile(local, path.join(backupDir, ...item.thread.file.relativePath.split('/')));
                    }
                    if (await this.deleteThread(client, local, item.thread.threadId)) {
                        unlisted += 1;
                    }
                    this.headers.delete(local);
                    result.push(item);
                } catch (err) {
                    log.warn(`could not ${backupDir ? 'back up and ' : ''}delete ${local}: ${err}`);
                    result.push({ ...item, outcome: 'failed' });
                }
            }
        } finally {
            await client?.close();
        }
        if (client) {
            log.info(`removed ${unlisted} moved Codex chat(s) from the local Codex history`);
        }
        return result;
    }

    /** 로컬 Codex app-server. CLI 가 없거나 시작하지 못하면 undefined 이고, 그때는 대화 파일만 지운다. */
    private async openLocalCodex(codexHome: string): Promise<AppServerClient | undefined> {
        const log = logger();
        const cli = await adapter.findLocalCli(this.localCodex.extensionsDir);
        if (!cli) {
            log.info('no local Codex CLI found; deleting the moved chat files only, so the local Codex history may still list them');
            return undefined;
        }
        try {
            const client = await adapter.connectLocalCodex(cli, codexHome, this.localCodex.clientVersion);
            log.info(`using the local Codex CLI ${cli} to remove the moved chats from the local Codex history`);
            return client;
        } catch (err) {
            log.warn(`could not start the local Codex CLI ${cli}; deleting the moved chat files only: ${err}`);
            return undefined;
        }
    }

    /**
     * 대화 하나를 PC 에서 지운다. 로컬 Codex 가 이 대화를 이 파일로 알고 있으면 Codex 가 파일과 색인을 지우게 하고, 로컬 Codex 목록에서 뺐으면 true 를 반환한다.
     * thread/delete 는 Codex 가 아는 경로의 파일을 지우므로, 같은 ID 의 다른 파일(사용자가 복사해 둔 것 등)을 알고 있으면 쓰지 않는다. 파일이 남으면 직접 지운다.
     */
    private async deleteThread(client: AppServerClient | undefined, local: string, threadId: string): Promise<boolean> {
        let unlisted = false;
        if (client && (await this.isListedAt(client, threadId, local))) {
            try {
                await client.request('thread/delete', { threadId });
                unlisted = true;
            } catch (err) {
                logger().warn(`the local Codex could not delete ${threadId}; deleting the file only: ${err}`);
            }
        }
        if (await shared.statFile(local)) {
            await shared.deleteLocalFile(local);
        }
        return unlisted;
    }

    /** 로컬 Codex 가 이 대화를 이 파일로 알고 있는지. thread/read 는 색인에 없는 대화를 찾아 색인에 넣는다. */
    private async isListedAt(client: AppServerClient, threadId: string, local: string): Promise<boolean> {
        try {
            const result = (await client.request('thread/read', { threadId, includeTurns: false })) as { thread?: { path?: unknown } } | undefined;
            const reported = result?.thread?.path;
            if (typeof reported === 'string' && (await adapter.isSameLocalFile(reported, local))) {
                return true;
            }
            logger().info(`the local Codex has ${threadId} at ${String(reported)}, not ${local}; deleting the file only`);
        } catch (err) {
            logger().warn(`the local Codex could not read ${threadId}; deleting the file only: ${err}`);
        }
        return false;
    }

    private finishedFile(): string {
        return path.join(this.storageDir, FINISHED_FILE);
    }
}
