/**
 * Boundary for Codex conversation history migration. Finds old Airlock conversations left in the local Codex home and moves them from a remote window to the remote Codex home.
 *
 * Order of the move: for each conversation, read → (for a Windows conversation) replace shadow path values with the remote path → write to the same relative path in the remote Codex home under
 * a temporary name and rename → read back on the remote host and compare hashes. Then the remote extension restores modification times and puts the conversations into the remote Codex index.
 * Only conversations confirmed in the remote index and unchanged in the meantime are deleted locally, because the official extension reads the conversation list only from the index.
 * If a different conversation with the same ID exists remotely, it is not overwritten and the local copy stays. Failed conversations are kept, and retrying continues the move.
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

/** Completion record file of finished moves. */
const FINISHED_FILE = 'codex-migration.json';
const NO_CODEX_MESSAGE = 'Codex is not installed on the remote host. Install the Codex extension there first; it is needed to list the moved chats. Then try again.';

/** One group of Codex conversations left locally and its state. */
export interface FoundCodexConversations {
    conversations: CodexConversations;
    /** Only conversations intentionally kept by a finished move remain. Not counted as a pending task. */
    settled: boolean;
}

/** Result of moving one conversation. */
interface ThreadOutcome {
    thread: CodexThread;
    outcome: FileOutcome;
    /** State just before reading. Compared again just before deletion. */
    before?: MigrationFile;
    /** Path of the remote file relative to the Codex home. uploaded is true if it was uploaded this time. */
    remotePath?: string;
    uploaded?: boolean;
}

/** Values needed to find and run the local Codex CLI when deleting moved conversations locally. */
export interface LocalCodexOptions {
    /** Extensions install folder where this extension is installed. In a remote window the local official Codex extension is looked up here. */
    extensionsDir: string;
    /** Version of this extension reported to the app-server. */
    clientVersion: string;
}

/** Header cache entry. If size and modification time are the same, it is not read again. */
interface CachedHeader {
    size: number;
    mtimeMs: number;
    header: RolloutHeader;
}

export class CodexMigration {
    private readonly headers = new Map<string, CachedHeader>();

    constructor(private readonly storageDir: string, private readonly sessions: () => Promise<LegacySession[]>, private readonly localCodex: LocalCodexOptions) {}

    /** Finds old Airlock conversations in all local Codex homes and groups them by remote folder. */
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
     * Moves one conversation group to the remote Codex home of the remote folder (folder: URI of this window's remote workspace folder).
     * If the remote host has no official Codex extension, or another window is moving the same group, nothing is moved and an exception is thrown.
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

    /** Conversation file header. If size and modification time are the same, the previously read result is used. If unreadable, it is treated as not an old Airlock conversation. */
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
     * Uploads one conversation and returns the result. Content is compared in decompressed form (the remote Codex decompresses and rewrites the file when it resumes).
     * If the shadow path was replaced, the file is uploaded decompressed; otherwise the original file is uploaded as is.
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

    /** If the remote host has the same conversation file (compressed or decompressed), checks whether the content is the same. undefined if none. */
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
     * Puts conversations present on the remote host (moved, present) into the remote Codex index. Conversations not confirmed in the index become failed and stay locally.
     * If a different conversation with the same ID exists remotely so it could not be indexed, the file uploaded this time is deleted and it is left as conflict.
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
     * Deletes locally the conversations confirmed in the remote index. Files changed after reading are not deleted and become changed.
     * If a local Codex CLI exists, it deletes with thread/delete so that the local Codex index and name records are cleaned up too. Deleting only the file leaves conversations in the local Codex list that cannot be opened.
     * If backupDir is given, files are copied under it and verified before deletion. Conversations that could not be copied are not deleted and become failed.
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

    /** Local Codex app-server. undefined if there is no CLI or it could not start, in which case only the conversation files are deleted. */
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
     * Deletes one conversation locally. If the local Codex knows this conversation by this file, Codex deletes the file and the index, and returns true if it was removed from the local Codex list.
     * thread/delete deletes the file at the path Codex knows, so it is not used if Codex knows a different file with the same ID (such as a copy the user made). If the file remains it is deleted directly.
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

    /** Whether the local Codex knows this conversation by this file. thread/read finds a conversation missing from the index and adds it to the index. */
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
