/**
 * Boundary for Claude Code conversation history migration. Finds old conversation history left on the local machine and moves it from a remote window to the history location of the remote CLI.
 *
 * Order of the move: for each file, read → replace cwd values with the remote path → write to the remote host under a temporary name and rename → read back on the remote host and compare hashes.
 * When all are done, the original modification times are set on the remote host, and only files confirmed to have the same content remotely and unchanged in the meantime are deleted locally.
 * If a backup folder is given, files are copied under it and verified before deletion, and files that could not be copied are not deleted.
 * If a different file with the same name exists remotely, it is not overwritten and the local copy stays. Failed files are kept, and retrying continues the move.
 */

import * as path from 'node:path';

import type { ModifiedTime } from 'airgap-agent-common/claude-code';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import * as shared from '../../core/migration/adapter';
import type { FileOutcome, MigrationFile, MigrationProgress, MigrationResult, MoveOptions } from '../../core/migration/model';
import { backupSegments, contentDigest, isSafeToDelete, isSettled, isUnchanged, recordFinished, summarizeOutcomes } from '../../core/migration/service';
import { hostLabel } from '../../core/remote';
import type { LegacySession } from '../../legacy/model';
import * as adapter from './adapter';
import type { LocalConversations, MigrationTarget, RetentionCheck } from './model';
import { collectCwdValues, cwdValuesToRewrite, expiredConversationCount, legacyShadowKey, localProjectDirCandidates, PROJECTS_DIR, remoteFilePath, remoteProjectDir, rewriteCwdValues, summarizeConversations } from './service';

/** Completion record file of finished moves. */
const FINISHED_FILE = 'claude-migration.json';

/** One local conversation history and its state. */
export interface FoundConversations {
    conversations: LocalConversations;
    /** Only files intentionally kept by a finished move remain. Not counted as a pending task. */
    settled: boolean;
}

export class ClaudeMigration {
    constructor(private readonly storageDir: string, private readonly sessions: () => Promise<LegacySession[]>) {}

    /** Finds the conversation history folders of old shadows in all local CLI config directories. Empty folders are excluded. */
    async findLocal(): Promise<FoundConversations[]> {
        const sessions = await this.sessions();
        const sessionByKey = new Map(sessions.map((session) => [session.dirName, session]));
        const keyByName = new Map(sessions.flatMap((session) => localProjectDirCandidates([session.shadowPath]).map((name) => [name, session.dirName] as const)));
        const finished = await shared.readFinished(this.finishedFile());
        const found: FoundConversations[] = [];
        const seen = new Set<string>();
        for (const configDir of adapter.localConfigDirs()) {
            const projects = path.join(configDir, PROJECTS_DIR);
            for (const name of await adapter.listSubdirectories(projects)) {
                const key = legacyShadowKey(name) ?? keyByName.get(name);
                const localDir = path.join(projects, name);
                if (!key || seen.has(localDir)) {
                    continue;
                }
                seen.add(localDir);
                const files = await adapter.scanFiles(localDir);
                if (files.length === 0) {
                    continue;
                }
                const conversations = summarizeConversations(localDir, key, sessionByKey.get(key), files);
                found.push({ conversations, settled: isSettled(conversations.files, finished.find((entry) => entry.id === localDir)) });
            }
        }
        return found;
    }

    /** Compares the conversations to move with the retention period of the remote CLI. Call it after the remote extension is ready. */
    async checkRetention(conversations: LocalConversations, folder: vscode.Uri): Promise<RetentionCheck> {
        const { retention } = await adapter.remoteClaudeLocation(folder.path);
        return { retention, expired: expiredConversationCount(conversations.files, retention.days, Date.now()), total: conversations.conversationCount };
    }

    /**
     * Moves one conversation history folder to the remote CLI location of the remote folder (folder: URI of this window's remote workspace folder).
     * Throws if another window is moving the same folder.
     */
    async move(conversations: LocalConversations, folder: vscode.Uri, onProgress: (progress: MigrationProgress) => void, options: MoveOptions = {}): Promise<MigrationResult> {
        const log = logger();
        const lock = shared.lockFile(this.storageDir, conversations.localDir);
        if (!(await shared.acquireLock(lock))) {
            throw new Error('These conversations are being moved in another window.');
        }
        try {
            const location = await adapter.remoteClaudeLocation(folder.path);
            const target: MigrationTarget = { remoteDir: remoteProjectDir(location.configDir, location.projectPath), remoteCwd: location.projectPath };
            log.info(`moving ${conversations.files.length} file(s) (${conversations.totalBytes} bytes) from ${conversations.localDir} to ${folder.authority}:${target.remoteDir}`);
            const outcomes: { file: MigrationFile; outcome: FileOutcome; before?: MigrationFile }[] = [];
            const times: ModifiedTime[] = [];
            let doneBytes = 0;
            for (const file of conversations.files) {
                const outcome = await this.moveFile(conversations, file, folder, target);
                outcomes.push({ file, outcome: outcome.outcome, before: outcome.before });
                if (outcome.outcome === 'moved' && outcome.before) {
                    times.push({ path: remoteFilePath(target.remoteDir, file.relativePath), mtimeMs: outcome.before.mtimeMs });
                }
                doneBytes += file.size;
                onProgress({ doneBytes, totalBytes: conversations.totalBytes });
            }
            await this.restoreTimes(times);
            const backupDir = options.backupRoot ? path.join(options.backupRoot, ...backupSegments(hostLabel(folder.authority), folder.path, 'claude')) : undefined;
            const settled = await this.deleteLocalCopies(conversations.localDir, outcomes, backupDir);
            const result = summarizeOutcomes(settled.map((item) => ({ relativePath: item.file.relativePath, outcome: item.outcome })));
            log.info(`moved ${result.moved} file(s); kept ${result.kept.length}; failed ${result.failed.length}`);
            if (result.failed.length === 0) {
                const list = await shared.readFinished(this.finishedFile());
                await shared.writeFinished(this.finishedFile(), recordFinished(list, { id: conversations.localDir, finishedAt: Date.now(), kept: result.kept }));
            }
            return result;
        } finally {
            await shared.releaseLock(lock);
        }
    }

    /** Moves one file and returns the result. before is the state just before reading, and is compared again just before deletion. */
    private async moveFile(conversations: LocalConversations, file: MigrationFile, folder: vscode.Uri, target: MigrationTarget): Promise<{ outcome: FileOutcome; before?: MigrationFile }> {
        const log = logger();
        const local = adapter.localPath(conversations.localDir, file.relativePath);
        const stat = await shared.statFile(local);
        if (!stat) {
            return { outcome: 'changed' };
        }
        const before: MigrationFile = { relativePath: file.relativePath, ...stat };
        try {
            const original = await adapter.readLocalFile(local);
            const fromValues = cwdValuesToRewrite(collectCwdValues(original), path.basename(conversations.localDir), conversations.session?.shadowPath);
            const bytes = rewriteCwdValues(original, fromValues, target.remoteCwd).bytes;
            const digest = contentDigest(bytes);
            const uri = folder.with({ path: remoteFilePath(target.remoteDir, file.relativePath) });
            const existing = await shared.readRemoteFile(uri);
            if (existing) {
                return { outcome: contentDigest(existing) === digest ? 'present' : 'conflict', before };
            }
            if (!(await shared.createRemoteFile(uri, bytes))) {
                const raced = await shared.readRemoteFile(uri);
                return { outcome: raced && contentDigest(raced) === digest ? 'present' : 'conflict', before };
            }
            const readBack = await shared.readRemoteFile(uri);
            if (!readBack || contentDigest(readBack) !== digest) {
                log.warn(`verification failed for ${file.relativePath}`);
                return { outcome: 'failed', before };
            }
            return { outcome: 'moved', before };
        } catch (err) {
            log.warn(`could not move ${file.relativePath}: ${err}`);
            return { outcome: 'failed', before };
        }
    }

    /** Sets the original modification times on the moved files. A failure does not make the move fail (only the dates in the conversation list differ). */
    private async restoreTimes(times: ModifiedTime[]): Promise<void> {
        if (times.length === 0) {
            return;
        }
        try {
            const failed = await adapter.setRemoteModifiedTimes(times);
            if (failed.length > 0) {
                logger().warn(`could not restore the modified time of ${failed.length} file(s)`);
            }
        } catch (err) {
            logger().warn(`could not restore modified times: ${err}`);
        }
    }

    /**
     * Deletes locally the files confirmed to have the same content remotely. Files changed after reading are not deleted and become changed.
     * If backupDir is given, files are copied under it and verified before deletion. Files that could not be copied are not deleted and become failed.
     * Empty folders are also cleaned up. Returns the list of changed results.
     */
    private async deleteLocalCopies(localDir: string, outcomes: { file: MigrationFile; outcome: FileOutcome; before?: MigrationFile }[], backupDir: string | undefined): Promise<{ file: MigrationFile; outcome: FileOutcome }[]> {
        const log = logger();
        const result: { file: MigrationFile; outcome: FileOutcome }[] = [];
        for (const item of outcomes) {
            if (!isSafeToDelete(item.outcome)) {
                result.push(item);
                continue;
            }
            const local = adapter.localPath(localDir, item.file.relativePath);
            const now = await shared.statFile(local);
            if (!isUnchanged(item.before ?? item.file, now)) {
                result.push({ file: item.file, outcome: 'changed' });
                continue;
            }
            try {
                if (backupDir) {
                    await shared.backupLocalFile(local, path.join(backupDir, ...item.file.relativePath.split('/')));
                }
                await shared.deleteLocalFile(local);
                result.push(item);
            } catch (err) {
                log.warn(`could not ${backupDir ? 'back up and ' : ''}delete ${local}: ${err}`);
                result.push({ file: item.file, outcome: 'failed' });
            }
        }
        if (backupDir) {
            log.info(`kept backup copies of the moved files in ${backupDir}`);
        }
        if (await adapter.removeEmptyDirectories(localDir)) {
            log.info(`removed ${localDir}`);
        }
        return result;
    }

    private finishedFile(): string {
        return path.join(this.storageDir, FINISHED_FILE);
    }
}
