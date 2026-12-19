/**
 * Claude Code 대화 기록 이전 경계. PC 에 남은 옛 대화 기록을 찾고, 원격 창에서 원격 CLI 의 대화 기록 위치로 옮긴다.
 *
 * 옮기는 순서: 파일마다 읽기 → cwd 값을 원격 경로로 바꾸기 → 원격에 임시 이름으로 쓰고 이름 바꾸기 → 원격에서 다시 읽어 해시 비교.
 * 모두 끝나면 원래 수정 시각을 원격에 지정하고, 원격에 같은 내용이 있다고 확인했고 그사이 바뀌지 않은 파일만 PC 에서 지운다.
 * 원격에 다른 내용의 같은 파일이 있으면 덮어쓰지 않고 PC 에 남긴다. 실패한 파일은 남겨 두고 다시 시도하면 이어서 옮긴다.
 */

import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { ModifiedTime } from 'airgap-agent-common/claude-code';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../../core/files';
import type { LegacySession } from '../../legacy/model';
import * as adapter from './adapter';
import type { FileOutcome, LocalConversations, MigrationFile, MigrationProgress, MigrationResult, MigrationTarget } from './model';
import { collectCwdValues, contentDigest, cwdValuesToRewrite, FINISHED_LIST_VERSION, isSafeToDelete, isSettled, isUnchanged, legacyShadowKey, localProjectDirCandidates, parseFinishedMigrations, PROJECTS_DIR, recordFinished, remoteFilePath, remoteProjectDir, rewriteCwdValues, summarizeConversations, summarizeOutcomes } from './service';

/** 끝난 이전 기록 파일. */
const FINISHED_FILE = 'claude-migration.json';
/** 이전 잠금 파일을 두는 폴더. */
const LOCKS_DIR = 'locks';
const LOCK_SUFFIX = '.lock';
const LOCK_NAME_LENGTH = 16;
const DIGEST_ALGORITHM = 'sha256';

/** PC 에 남은 대화 기록 하나와 상태. */
export interface FoundConversations {
    conversations: LocalConversations;
    /** 이미 끝난 이전에서 일부러 남긴 파일만 있다. 할 일로 보지 않는다. */
    settled: boolean;
}

export class ClaudeMigration {
    constructor(private readonly storageDir: string, private readonly sessions: () => Promise<LegacySession[]>) {}

    /** 모든 로컬 CLI 설정 디렉터리에서 옛 shadow 의 대화 기록 폴더를 찾는다. 빈 폴더는 뺀다. */
    async findLocal(): Promise<FoundConversations[]> {
        const sessions = await this.sessions();
        const sessionByKey = new Map(sessions.map((session) => [session.dirName, session]));
        const keyByName = new Map(sessions.flatMap((session) => localProjectDirCandidates([session.shadowPath]).map((name) => [name, session.dirName] as const)));
        const finished = parseFinishedMigrations((await readTextFile(this.finishedFile())) ?? '');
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
                found.push({ conversations, settled: isSettled(conversations, finished.find((entry) => entry.localDir === localDir)) });
            }
        }
        return found;
    }

    /**
     * 대화 기록 폴더 하나를 원격 폴더(folder: 이 창의 원격 워크스페이스 폴더 URI)의 원격 CLI 위치로 옮긴다.
     * 다른 창이 같은 폴더를 옮기는 중이면 예외를 던진다.
     */
    async move(conversations: LocalConversations, folder: vscode.Uri, onProgress: (progress: MigrationProgress) => void): Promise<MigrationResult> {
        const log = logger();
        const lock = this.lockFile(conversations.localDir);
        if (!(await adapter.acquireLock(lock))) {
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
            const settled = await this.deleteLocalCopies(conversations.localDir, outcomes);
            const result = summarizeOutcomes(settled.map((item) => ({ relativePath: item.file.relativePath, outcome: item.outcome })));
            log.info(`moved ${result.moved} file(s); kept ${result.kept.length}; failed ${result.failed.length}`);
            if (result.failed.length === 0) {
                const list = parseFinishedMigrations((await readTextFile(this.finishedFile())) ?? '');
                await writeJsonFile(this.finishedFile(), { version: FINISHED_LIST_VERSION, finished: recordFinished(list, { localDir: conversations.localDir, finishedAt: Date.now(), kept: result.kept }) });
            }
            return result;
        } finally {
            await adapter.releaseLock(lock);
        }
    }

    /** 파일 하나를 옮기고 결과를 반환한다. before 는 읽기 직전의 상태로, 지우기 직전에 다시 비교한다. */
    private async moveFile(conversations: LocalConversations, file: MigrationFile, folder: vscode.Uri, target: MigrationTarget): Promise<{ outcome: FileOutcome; before?: MigrationFile }> {
        const log = logger();
        const local = adapter.localPath(conversations.localDir, file.relativePath);
        const stat = await adapter.statFile(local);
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
            const existing = await adapter.readRemoteFile(uri);
            if (existing) {
                return { outcome: contentDigest(existing) === digest ? 'present' : 'conflict', before };
            }
            if (!(await adapter.createRemoteFile(uri, bytes))) {
                const raced = await adapter.readRemoteFile(uri);
                return { outcome: raced && contentDigest(raced) === digest ? 'present' : 'conflict', before };
            }
            const readBack = await adapter.readRemoteFile(uri);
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

    /** 옮긴 파일에 원래 수정 시각을 지정한다. 실패해도 이전은 끝난 것으로 본다(대화 목록의 날짜만 달라진다). */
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
     * 원격에 같은 내용이 있다고 확인한 파일을 PC 에서 지운다. 읽은 뒤 바뀐 파일은 지우지 않고 changed 로 바꾼다.
     * 빈 폴더도 정리한다. 바뀐 결과 목록을 반환한다.
     */
    private async deleteLocalCopies(localDir: string, outcomes: { file: MigrationFile; outcome: FileOutcome; before?: MigrationFile }[]): Promise<{ file: MigrationFile; outcome: FileOutcome }[]> {
        const log = logger();
        const result: { file: MigrationFile; outcome: FileOutcome }[] = [];
        for (const item of outcomes) {
            if (!isSafeToDelete(item.outcome)) {
                result.push(item);
                continue;
            }
            const local = adapter.localPath(localDir, item.file.relativePath);
            const now = await adapter.statFile(local);
            if (!isUnchanged(item.before ?? item.file, now)) {
                result.push({ file: item.file, outcome: 'changed' });
                continue;
            }
            try {
                await adapter.deleteLocalFile(local);
                result.push(item);
            } catch (err) {
                log.warn(`could not delete ${local}: ${err}`);
                result.push({ file: item.file, outcome: 'failed' });
            }
        }
        if (await adapter.removeEmptyDirectories(localDir)) {
            log.info(`removed ${localDir}`);
        }
        return result;
    }

    private finishedFile(): string {
        return path.join(this.storageDir, FINISHED_FILE);
    }

    private lockFile(localDir: string): string {
        const name = createHash(DIGEST_ALGORITHM).update(localDir).digest('hex').slice(0, LOCK_NAME_LENGTH);
        return path.join(this.storageDir, LOCKS_DIR, `${name}${LOCK_SUFFIX}`);
    }
}
