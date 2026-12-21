/**
 * 대화 기록 이전 공용 입출력. Claude Code 와 Codex 이전이 함께 쓴다.
 * 로컬 파일은 node:fs, 원격 파일은 vscode.workspace.fs(원격 파일시스템 프로바이더)로 다룬다.
 */

import { mkdir, open, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../files';
import type { FinishedMigration } from './model';
import { contentDigest, FINISHED_LIST_VERSION, lockName, numberedFileName, parseFinishedMigrations, UPLOAD_SUFFIX } from './service';

const FILE_NOT_FOUND = 'FileNotFound';
const FILE_EXISTS = 'FileExists';
const ALREADY_EXISTS = 'EEXIST';
/** 이전 잠금 파일을 두는 폴더. */
const LOCKS_DIR = 'locks';
const LOCK_SUFFIX = '.lock';
/** 이전 잠금 파일을 버려진 것으로 보는 시간. 창이 이전 도중 닫히면 잠금이 남는다. */
const LOCK_STALE_MS = 60 * 60 * 1000;
/** 같은 이름의 다른 사본이 있을 때 번호를 붙여 볼 최대 횟수. */
const MAX_BACKUP_NAMES = 100;

/** 파일의 크기와 수정 시각. 없으면 undefined. */
export async function statFile(file: string): Promise<{ size: number; mtimeMs: number } | undefined> {
    try {
        const info = await stat(file);
        return info.isFile() ? { size: info.size, mtimeMs: info.mtimeMs } : undefined;
    } catch {
        return undefined;
    }
}

export async function deleteLocalFile(file: string): Promise<void> {
    await unlink(file);
}

/**
 * PC 파일을 백업 위치로 복사하고, 다시 읽어 내용이 같은지 확인한다. 수정 시각도 원본과 맞춘다. 둔 경로를 반환한다.
 * 다른 드라이브·볼륨이어도 되도록 이름 바꾸기 대신 복사한다. 같은 이름의 파일이 있으면 내용이 같을 때만 그대로 쓰고,
 * 다르면 번호를 붙인 이름으로 둔다. 확인하지 못하면 예외를 던지고, 부른 쪽은 원본을 지우지 않는다.
 */
export async function backupLocalFile(source: string, target: string): Promise<string> {
    const bytes = await readFile(source);
    const digest = contentDigest(bytes);
    const info = await stat(source);
    await mkdir(path.dirname(target), { recursive: true });
    for (let attempt = 0; attempt < MAX_BACKUP_NAMES; attempt += 1) {
        const candidate = attempt === 0 ? target : path.join(path.dirname(target), numberedFileName(path.basename(target), attempt, path));
        const existing = await readFile(candidate).catch(() => undefined);
        if (existing) {
            if (contentDigest(existing) === digest) {
                return candidate;
            }
            continue;
        }
        try {
            await writeFile(candidate, bytes, { flag: 'wx' });
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === ALREADY_EXISTS) {
                continue;
            }
            throw err;
        }
        if (contentDigest(await readFile(candidate)) !== digest) {
            throw new Error(`the backup copy ${candidate} does not match the original`);
        }
        await utimes(candidate, info.atime, info.mtime);
        return candidate;
    }
    throw new Error(`no free name for the backup copy of ${target}`);
}

/** 묶음 ID 의 이전 잠금 파일 경로(`<저장소>/locks/<해시>.lock`). */
export function lockFile(storageDir: string, id: string): string {
    return path.join(storageDir, LOCKS_DIR, `${lockName(id)}${LOCK_SUFFIX}`);
}

/**
 * 이전 잠금을 잡는다. 여러 창이 같은 묶음을 동시에 옮기지 않게 한다. 잡았으면 true.
 * 버려진 잠금(창이 이전 도중 닫힌 경우)은 한 번 지우고 다시 시도한다.
 */
export async function acquireLock(file: string): Promise<boolean> {
    await mkdir(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const handle = await open(file, 'wx');
            await handle.writeFile(`${process.pid}\n`);
            await handle.close();
            return true;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== ALREADY_EXISTS) {
                throw err;
            }
            const info = await stat(file).catch(() => undefined);
            if (info && Date.now() - info.mtimeMs < LOCK_STALE_MS) {
                return false;
            }
            await unlink(file).catch(() => undefined);
        }
    }
    return false;
}

export async function releaseLock(file: string): Promise<void> {
    await unlink(file).catch(() => undefined);
}

/** 끝난 이전 기록을 읽는다. 없으면 빈 목록. */
export async function readFinished(file: string): Promise<FinishedMigration[]> {
    return parseFinishedMigrations((await readTextFile(file)) ?? '');
}

export async function writeFinished(file: string, finished: FinishedMigration[]): Promise<void> {
    await writeJsonFile(file, { version: FINISHED_LIST_VERSION, finished });
}

/** 원격 파일을 읽는다. 없으면 undefined. 그 밖의 오류는 던진다. */
export async function readRemoteFile(uri: vscode.Uri): Promise<Uint8Array | undefined> {
    try {
        return await vscode.workspace.fs.readFile(uri);
    } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === FILE_NOT_FOUND) {
            return undefined;
        }
        throw err;
    }
}

/**
 * 원격 파일을 만든다. 임시 이름으로 다 쓴 뒤 이름을 바꾸므로, 중간에 멈춰도 불완전한 파일이 제 이름으로 남지 않는다.
 * 그사이 같은 이름의 파일이 생겼으면 덮어쓰지 않고 false 를 반환한다.
 */
export async function createRemoteFile(uri: vscode.Uri, bytes: Uint8Array): Promise<boolean> {
    const temp = uri.with({ path: `${uri.path}${UPLOAD_SUFFIX}` });
    await vscode.workspace.fs.createDirectory(uri.with({ path: path.posix.dirname(uri.path) }));
    await vscode.workspace.fs.writeFile(temp, bytes);
    try {
        await vscode.workspace.fs.rename(temp, uri, { overwrite: false });
        return true;
    } catch (err) {
        await vscode.workspace.fs.delete(temp).then(undefined, () => undefined);
        if (err instanceof vscode.FileSystemError && err.code === FILE_EXISTS) {
            return false;
        }
        throw err;
    }
}
