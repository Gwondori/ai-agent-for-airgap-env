/**
 * 확장을 지울 때의 중계 설정 정리(파일 I/O). vscode API 에 의존하지 않는다. 실행 중인 확장(adapter)과 제거 훅(src/uninstall.ts)이 같이 쓴다.
 *
 * VS Code 는 확장을 지워도 사용자 설정을 지우지 않는다. 중계를 켠 채 지우면 Remote-SSH 프록시 설정이 남아 원격 서버가 계속 이 확장의
 * 원격 프록시 포트를 받는다. 원격 확장이 남아 있으면 그 포트를 열어 직접 연결하지만, 원격 확장까지 없어지면(지웠거나 서버 폴더를 새로 만듦)
 * 원격 프로그램의 인터넷 연결이 모두 실패한다.
 * 그래서 쓴 값을 확장 설치 폴더의 기록 파일에 남기고, VS Code 가 다음 시작 때 실행하는 제거 훅이 그 값만 지운다.
 * 기록을 설치 폴더에 두는 이유: 훅은 사용자 데이터 폴더 위치를 받지 못하고 자기 위치만 안다. 확장 저장소(globalStorage)는 훅이 끝난 뒤 지워진다.
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { readTextFile, writeJsonFile } from '../core/files';
import type { RelayCleanupRecord, RelayHosts } from './model';
import { isExtensionVersionFolder, mergeCleanupEntries, parseCleanupRecord, withCleanupEntries, withoutRelayProxies } from './service';

/** 설치 폴더 안의 기록 파일. */
export const CLEANUP_RECORD_FILE = 'relay-cleanup.json';
const MANIFEST_FILE = 'package.json';
const SETTINGS_FILE = 'settings.json';
const PROFILES_FOLDER = 'profiles';
const TEXT_ENCODING = 'utf8';

export interface CleanupLog {
    info(message: string): void;
    warn(message: string): void;
}

async function readRecord(extensionDir: string): Promise<RelayCleanupRecord> {
    const text = await readTextFile(path.join(extensionDir, CLEANUP_RECORD_FILE));
    if (text === undefined) {
        return { entries: [] };
    }
    try {
        return parseCleanupRecord(JSON.parse(text));
    } catch {
        return { entries: [] };
    }
}

/**
 * 켠 호스트를 기록에 더한다. 바뀌었으면 true.
 * 여러 창이 동시에 쓰면 한쪽이 더한 항목이 빠질 수 있지만, 창마다 활성화될 때와 중계를 켤 때 다시 더하므로 곧 채워진다.
 */
export async function recordCleanupEntries(extensionDir: string, userDir: string, hosts: RelayHosts): Promise<boolean> {
    const next = withCleanupEntries(await readRecord(extensionDir), userDir, hosts);
    if (!next) {
        return false;
    }
    await writeJsonFile(path.join(extensionDir, CLEANUP_RECORD_FILE), next);
    return true;
}

/** 설치 폴더의 manifest 에서 확장 ID(`publisher.name`)를 읽는다. */
async function extensionId(extensionDir: string): Promise<string | undefined> {
    try {
        const manifest = JSON.parse(await readFile(path.join(extensionDir, MANIFEST_FILE), TEXT_ENCODING)) as { publisher?: unknown; name?: unknown };
        return typeof manifest.publisher === 'string' && typeof manifest.name === 'string' ? `${manifest.publisher}.${manifest.name}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 기록을 찾을 설치 폴더들: 이 폴더와, 같은 확장의 다른 버전 폴더(같이 지워질 것).
 * 훅은 가장 높은 버전 폴더에서 실행되는데, 업데이트한 뒤 그 버전이 한 번도 켜지지 않았으면 기록은 옛 버전 폴더에만 있다.
 */
async function recordFolders(extensionDir: string): Promise<string[]> {
    const id = await extensionId(extensionDir);
    if (!id) {
        return [extensionDir];
    }
    const parent = path.dirname(extensionDir);
    const names = await readdir(parent).catch((): string[] => []);
    const others = names.filter((name) => isExtensionVersionFolder(name, id)).map((name) => path.join(parent, name)).filter((folder) => folder !== extensionDir);
    return [extensionDir, ...others];
}

/** 사용자 설정 폴더의 설정 파일들: 기본 프로필과 다른 프로필. Remote-SSH 프록시 설정은 프로필마다 따로 저장된다. */
async function settingsFiles(userDir: string): Promise<string[]> {
    const profiles = await readdir(path.join(userDir, PROFILES_FOLDER), { withFileTypes: true }).catch(() => []);
    const profileFiles = profiles.filter((entry) => entry.isDirectory()).map((entry) => path.join(userDir, PROFILES_FOLDER, entry.name, SETTINGS_FILE));
    return [path.join(userDir, SETTINGS_FILE), ...profileFiles];
}

/** 제거 훅 본문. 기록에 남은 값과 똑같은 Remote-SSH 프록시 항목을 그 사용자 설정 폴더의 모든 프로필 설정에서 지운다. */
export async function cleanUpRelaySettings(extensionDir: string, log: CleanupLog): Promise<void> {
    const records = await Promise.all((await recordFolders(extensionDir)).map(readRecord));
    const entries = mergeCleanupEntries(records);
    if (entries.length === 0) {
        log.info('no relay settings to remove');
        return;
    }
    for (const userDir of new Set(entries.map((entry) => entry.userDir))) {
        const own = entries.filter((entry) => entry.userDir === userDir);
        for (const file of await settingsFiles(userDir)) {
            const text = await readTextFile(file);
            if (text === undefined) {
                continue;
            }
            const result = withoutRelayProxies(text, own);
            if (!result) {
                continue;
            }
            try {
                // 제자리에 쓴다. 이름 바꾸기로 쓰면 심볼릭 링크인 설정 파일이 일반 파일로 바뀐다.
                await writeFile(file, result.text, TEXT_ENCODING);
                log.info(`removed ${result.removed.join(', ')} from ${file}`);
            } catch (err) {
                log.warn(`could not update ${file}: ${err}`);
            }
        }
    }
}
