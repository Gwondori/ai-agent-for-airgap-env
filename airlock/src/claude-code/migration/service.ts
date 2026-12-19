/**
 * Claude Code 대화 기록 이전 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 로컬 CLI 는 대화 기록을 `<설정 디렉터리>/projects/<작업 폴더 이름표>/` 에 남긴다. 이전 방식의 작업 폴더는 shadow 였으므로
 * 원격 CLI 가 같은 대화를 찾으려면 원격 작업 폴더의 이름표 폴더로 옮기고, 기록 안의 cwd 값을 원격 경로로 바꿔야 한다.
 */

import { posix } from 'node:path';

import type { ClaudeMigrationPlan, CwdRewrite, LegacySession, MigrationFile } from './model';

/** CLI 설정 디렉터리 안의 대화 기록 폴더 이름. */
export const PROJECTS_DIR = 'projects';
/** CLI 가 대화 기록 폴더 이름에 쓰는 최대 길이. 넘으면 잘라 내고 경로 해시를 붙인다 (CLI 2.1.352 확인). */
export const PROJECT_DIR_NAME_MAX_LENGTH = 200;
/** 대화 하나의 기록 파일 확장자. 대화 기록 폴더 바로 아래의 `<세션 id>.jsonl` 이 대화 하나다. */
export const TRANSCRIPT_EXTENSION = '.jsonl';

/** 옛 세션 메타데이터 파일 확장자. 같은 폴더의 `.mcp.json`, `.session.json`, `.codex.json` 은 다른 파일이다. */
const LEGACY_METADATA_EXTENSION = '.json';
/** 경로 해시(Java 문자열 해시)의 곱수와 표기 진법. CLI 의 긴 경로 이름표와 같아야 한다. */
const PATH_HASH_MULTIPLIER = 31;
const PATH_HASH_RADIX = 36;
const UTF8 = 'utf8';
const RELATIVE_SEPARATOR = '/';

/**
 * CLI 가 작업 폴더 경로로 만드는 대화 기록 폴더 이름. 영숫자가 아닌 UTF-16 글자를 하나씩 `-` 로 바꾸고,
 * 최대 길이를 넘으면 앞부분만 남긴 뒤 `-<경로 해시>` 를 붙인다 (CLI 2.1.352 에서 실행해 확인).
 */
export function projectDirName(projectPath: string): string {
    const sanitized = projectPath.replace(/[^a-zA-Z0-9]/g, '-');
    if (sanitized.length <= PROJECT_DIR_NAME_MAX_LENGTH) {
        return sanitized;
    }
    return `${sanitized.slice(0, PROJECT_DIR_NAME_MAX_LENGTH)}-${pathHash(projectPath)}`;
}

/** 원격 CLI 의 대화 기록 폴더 경로. remoteCwd 는 원격에서 실제 경로로 바꾼 작업 폴더다. */
export function remoteProjectDir(remoteConfigDir: string, remoteCwd: string): string {
    return posix.join(remoteConfigDir, PROJECTS_DIR, projectDirName(remoteCwd));
}

/** 로컬 대화 기록 폴더 이름 후보. 기록된 shadow 경로와 실제 경로가 다를 수 있어 둘 다 확인한다. 중복은 뺀다. */
export function localProjectDirCandidates(shadowPaths: string[]): string[] {
    return [...new Set(shadowPaths.map(projectDirName))];
}

/** shadows 폴더 목록에서 옛 세션 메타데이터가 있는 shadow 디렉터리 이름을 고른다. */
export function legacySessionDirNames(fileNames: string[]): string[] {
    return fileNames
        .filter((name) => name.endsWith(LEGACY_METADATA_EXTENSION))
        .map((name) => name.slice(0, -LEGACY_METADATA_EXTENSION.length))
        .filter((stem) => stem.length > 0 && !stem.includes('.'))
        .sort();
}

/** 옛 세션 메타데이터를 읽는다. 형식이 맞지 않으면 undefined 를 반환한다. */
export function parseLegacySession(dirName: string, text: string): LegacySession | undefined {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const record = value as Record<string, unknown>;
    const { shadowPath, remoteAuthority, remotePath } = record;
    if (!isNonEmptyString(shadowPath) || !isNonEmptyString(remoteAuthority) || !isNonEmptyString(remotePath)) {
        return undefined;
    }
    return { dirName, shadowPath, remoteAuthority, remotePath };
}

/**
 * 기록 안의 `"cwd":"<fromCwd>"` 를 모두 `"cwd":"<toCwd>"` 로 바꾼다. CLI 는 JSON.stringify 로 기록하므로 값은 같은 방식으로 인코딩한다.
 * UTF-8 은 한 글자의 중간에서 ASCII 바이트(`"`)로 시작하는 일치가 생기지 않으므로 바이트 단위로 바꿔도 정확하다.
 * 줄을 JSON 으로 풀었다 다시 쓰지 않아 나머지 내용은 바이트 그대로 유지된다. 바꿀 것이 없으면 입력을 그대로 반환한다.
 */
export function rewriteCwd(bytes: Uint8Array, fromCwd: string, toCwd: string): CwdRewrite {
    const source = toBuffer(bytes);
    const search = cwdToken(fromCwd);
    const replacement = cwdToken(toCwd);
    const parts: Buffer[] = [];
    let start = 0;
    let replaced = 0;
    for (let at = source.indexOf(search, start); at !== -1; at = source.indexOf(search, start)) {
        parts.push(source.subarray(start, at), replacement);
        start = at + search.length;
        replaced += 1;
    }
    if (replaced === 0) {
        return { bytes, replaced };
    }
    parts.push(source.subarray(start));
    return { bytes: Buffer.concat(parts), replaced };
}

/** 기록 안에 남은 `"cwd":"<cwd>"` 개수. 검증에 쓴다. */
export function countCwdReferences(bytes: Uint8Array, cwd: string): number {
    const source = toBuffer(bytes);
    const search = cwdToken(cwd);
    let count = 0;
    for (let at = source.indexOf(search); at !== -1; at = source.indexOf(search, at + search.length)) {
        count += 1;
    }
    return count;
}

/** 이전 계획을 만든다. 파일은 상대경로 순으로 정렬하고 대화 수와 전체 크기를 센다. */
export function buildMigrationPlan(session: LegacySession, localDir: string, remoteDir: string, remoteCwd: string, files: MigrationFile[]): ClaudeMigrationPlan {
    const sorted = [...files].sort((a, b) => compareText(a.relativePath, b.relativePath));
    const conversationCount = sorted.filter(isConversationTranscript).length;
    const totalBytes = sorted.reduce((sum, file) => sum + file.size, 0);
    return { session, localDir, remoteDir, remoteCwd, files: sorted, conversationCount, totalBytes };
}

/** 원격에서 다시 읽은 내용이 올린 내용과 같은지 확인한다. */
export function sameBytes(expected: Uint8Array, actual: Uint8Array): boolean {
    return toBuffer(expected).equals(toBuffer(actual));
}

/** 읽은 뒤 파일이 바뀌지 않았는지 확인한다. 바뀌었거나 없어졌으면 지우지 않는다. */
export function isUnchanged(before: MigrationFile, after: Pick<MigrationFile, 'size' | 'mtimeMs'> | undefined): boolean {
    return after !== undefined && after.size === before.size && after.mtimeMs === before.mtimeMs;
}

function isConversationTranscript(file: MigrationFile): boolean {
    return !file.relativePath.includes(RELATIVE_SEPARATOR) && file.relativePath.endsWith(TRANSCRIPT_EXTENSION);
}

function cwdToken(cwd: string): Buffer {
    return Buffer.from(`"cwd":${JSON.stringify(cwd)}`, UTF8);
}

function toBuffer(bytes: Uint8Array): Buffer {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Java 문자열 해시를 32비트 정수로 계산해 절댓값을 36진수로 나타낸다. */
function pathHash(value: string): string {
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
        hash = (Math.imul(hash, PATH_HASH_MULTIPLIER) + value.charCodeAt(i)) | 0;
    }
    return Math.abs(hash).toString(PATH_HASH_RADIX);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function compareText(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}
