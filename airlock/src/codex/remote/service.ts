/**
 * 원격 Codex 준비 로직. 순수 함수로만 구성하여 vscode·네트워크·파일시스템 없이 테스트한다.
 *
 * 원격이 폐쇄망이므로 로컬이 공식 Codex 확장과 같은 버전의 원격 플랫폼용 VSIX 를 Marketplace 에서 받고,
 * 그 안의 extension/bin/<binDir>/ 만 tar.gz 로 묶어 원격에 올린다. airlock-remote 가 풀어서 설치한다.
 */

import { join } from 'node:path';

import { CODEX_PROTOCOL_VERSION } from 'airlock-common/codex';
import type { CodexTarget } from 'airlock-common/codex';
import type { RemotePing } from 'airlock-common/remote';

/** Marketplace VSIX 다운로드 주소. VS Code 가 확장을 내려받는 공개 gallery 주소 형식이다. */
const MARKETPLACE_DOWNLOAD_URL = 'https://marketplace.visualstudio.com/_apis/public/gallery/publishers/{publisher}/vsextensions/{name}/{version}/vspackage?targetPlatform={target}';
/** VSIX 안에서 번들 디렉터리들이 있는 위치. */
const VSIX_BIN_PREFIX = 'extension/bin/';
const ZIP_DIRECTORY_SUFFIX = '/';
const EXTENSION_ID_SEPARATOR = '.';
/** zip 외부 속성의 상위 16비트가 유닉스 권한이다. 없으면 일반 파일 권한을 쓴다. */
const UNIX_MODE_SHIFT = 16;
const UNIX_MODE_MASK = 0o7777;
const DEFAULT_FILE_MODE = 0o644;
/** 로컬 캐시 디렉터리와 파일 확장자. */
const CACHE_DIR = 'codex';
const VSIX_EXTENSION = '.vsix';
const ARCHIVE_EXTENSION = '.tar.gz';

/** 확장 ID 를 publisher 와 name 으로 나눈다. 형식이 다르면 undefined. */
export function parseExtensionId(id: string): { publisher: string; name: string } | undefined {
    const index = id.indexOf(EXTENSION_ID_SEPARATOR);
    if (index <= 0 || index === id.length - 1) {
        return undefined;
    }
    return { publisher: id.slice(0, index), name: id.slice(index + 1) };
}

/** 원격 플랫폼용 VSIX 다운로드 주소. */
export function marketplaceDownloadUrl(publisher: string, name: string, version: string, target: CodexTarget): string {
    return MARKETPLACE_DOWNLOAD_URL.replace('{publisher}', encodeURIComponent(publisher))
        .replace('{name}', encodeURIComponent(name))
        .replace('{version}', encodeURIComponent(version))
        .replace('{target}', encodeURIComponent(target.vsixTarget));
}

/**
 * VSIX 의 zip 항목 이름을 올릴 압축 파일 안의 이름(<binDir>/...)으로 바꾼다. 번들 밖의 항목이나 디렉터리 항목이면 undefined.
 * airlock-remote 는 압축 파일의 최상위 디렉터리가 binDir 이라고 보고 푼다.
 */
export function archiveEntryName(zipEntryName: string, target: CodexTarget): string | undefined {
    const prefix = `${VSIX_BIN_PREFIX}${target.binDir}/`;
    if (!zipEntryName.startsWith(prefix) || zipEntryName.endsWith(ZIP_DIRECTORY_SUFFIX) || zipEntryName.includes('..')) {
        return undefined;
    }
    return zipEntryName.slice(VSIX_BIN_PREFIX.length);
}

/** zip 항목 외부 속성에서 유닉스 권한을 꺼낸다. 실행 파일 권한을 유지하기 위해 쓴다. */
export function entryMode(externalFileAttributes: number): number {
    const mode = (externalFileAttributes >>> UNIX_MODE_SHIFT) & UNIX_MODE_MASK;
    return mode === 0 ? DEFAULT_FILE_MODE : mode;
}

/** 로컬 캐시 위치. 같은 확장 버전·플랫폼이면 다른 원격에 다시 받지 않고 압축 파일을 재사용한다. */
export function cachePaths(storageRoot: string, extensionVersion: string, target: CodexTarget): { dir: string; vsix: string; archive: string } {
    const dir = join(storageRoot, CACHE_DIR, extensionVersion);
    return { dir, vsix: join(dir, `${target.vsixTarget}${VSIX_EXTENSION}`), archive: join(dir, `${target.binDir}${ARCHIVE_EXTENSION}`) };
}

/** 로컬 캐시 루트. 다른 확장 버전의 캐시를 지울 때 쓴다. */
export function cacheRoot(storageRoot: string): string {
    return join(storageRoot, CACHE_DIR);
}

/** 원격 airlock-remote 가 이 airlock 의 Codex 계약을 지원하는지 확인한다. 이전 버전이면 업데이트 후 창을 다시 열어야 한다. */
export function supportsCodex(ping: RemotePing | undefined): boolean {
    return ping?.codexProtocolVersion === CODEX_PROTOCOL_VERSION;
}

/** 내려받은 바이트 수를 진행 문구로 만든다. 전체 크기를 모르면 MB 만 보여준다. */
export function downloadProgressText(received: number, total: number | undefined): string {
    const megabytes = (received / (1024 * 1024)).toFixed(0);
    return total !== undefined && total > 0 ? `downloading ${megabytes} MB (${Math.floor((received / total) * 100)}%)` : `downloading ${megabytes} MB`;
}
