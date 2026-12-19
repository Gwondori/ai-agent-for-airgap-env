/**
 * Claude Code 대화 기록 이전 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 로컬 CLI 는 대화 기록을 `<설정 디렉터리>/projects/<작업 폴더 이름표>/` 에 남긴다. 이전 방식의 작업 폴더는 shadow 였으므로
 * 원격 CLI 가 같은 대화를 찾으려면 원격 작업 폴더의 이름표 폴더로 옮기고, 기록 안의 cwd 값을 원격 경로로 바꿔야 한다.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import type { LegacySession } from '../../legacy/model';

import type { FileOutcome, FinishedMigration, LocalConversations, MigrationFile, MigrationResult } from './model';

/** CLI 설정 디렉터리 안의 대화 기록 폴더 이름. */
export const PROJECTS_DIR = 'projects';
/** 환경변수가 없을 때 CLI 가 쓰는 홈 아래 설정 디렉터리 이름. */
export const DEFAULT_CONFIG_DIR_NAME = '.claude';
/** CLI 가 대화 기록 폴더 이름에 쓰는 최대 길이. 넘으면 잘라 내고 경로 해시를 붙인다 (CLI 2.1.352 확인). */
export const PROJECT_DIR_NAME_MAX_LENGTH = 200;
/** 대화 하나의 기록 파일 확장자. 대화 기록 폴더 바로 아래의 `<세션 id>.jsonl` 이 대화 하나다. */
export const TRANSCRIPT_EXTENSION = '.jsonl';
/** 원격에 올리는 동안 쓰는 임시 파일 이름 끝. 다 올린 뒤 이름을 바꿔, 중간에 멈춰도 불완전한 기록이 대화로 보이지 않게 한다. */
export const UPLOAD_SUFFIX = '.airgap-upload';
/** 끝난 이전 기록 파일 형식 버전. */
export const FINISHED_LIST_VERSION = 1;

/** 옛 shadow 대화 기록 폴더 이름의 끝. shadow 경로가 `.../shadows/<16자리 16진수>` 이므로 이름표가 이렇게 끝난다. */
const LEGACY_SHADOW_SUFFIX = /-shadows-([0-9a-f]{16})$/;
/** Windows 드라이브 문자로 시작하는 경로. VS Code 는 소문자, CLI 는 대문자로 기록할 수 있다. */
const DRIVE_PATH = /^([a-zA-Z]):/;
/** 경로 해시(Java 문자열 해시)의 곱수와 표기 진법. CLI 의 긴 경로 이름표와 같아야 한다. */
const PATH_HASH_MULTIPLIER = 31;
const PATH_HASH_RADIX = 36;
const DIGEST_ALGORITHM = 'sha256';
const UTF8 = 'utf8';
const RELATIVE_SEPARATOR = '/';
/** 기록 안의 cwd 값 시작. CLI 는 JSON.stringify 로 기록하므로 콜론 뒤에 공백이 없다. */
const CWD_PREFIX = Buffer.from('"cwd":"', UTF8);
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;

/** 경로 연산 중 이 모듈이 쓰는 부분. 로컬 OS 에 따라 path.win32 나 path.posix 를 넘긴다. */
export interface PathApi {
    isAbsolute(value: string): boolean;
    join(...parts: string[]): string;
}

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

/**
 * 로컬 대화 기록 폴더 이름 후보. 기록된 shadow 경로와 실제 경로가 다를 수 있어 모두 확인한다.
 * Windows 경로는 드라이브 문자를 대문자·소문자로 모두 넣는다. 중복은 뺀다.
 */
export function localProjectDirCandidates(shadowPaths: string[]): string[] {
    return [...new Set(shadowPaths.flatMap(driveCaseVariants).map(projectDirName))];
}

/** 옛 shadow 대화 기록 폴더 이름이면 shadow 이름(원격 호스트·경로 해시)을 꺼낸다. 아니면 undefined. */
export function legacyShadowKey(dirName: string): string | undefined {
    return LEGACY_SHADOW_SUFFIX.exec(dirName)?.[1];
}

/**
 * 로컬 CLI 설정 디렉터리 후보. 공식 확장 설정(claudeCode.environmentVariables)의 CLAUDE_CONFIG_DIR, 환경변수, 홈 순이다.
 * 옛 방식에서 어느 값으로 실행했는지 알 수 없으므로 모두 찾아본다. 절대경로가 아닌 값은 뺀다.
 */
export function localClaudeConfigDirs(settingValue: string | undefined, envValue: string | undefined, home: string, pathApi: PathApi): string[] {
    const configured = [settingValue, envValue].map((value) => value?.trim()).filter((value): value is string => !!value && pathApi.isAbsolute(value));
    return [...new Set([...configured, pathApi.join(home, DEFAULT_CONFIG_DIR_NAME)])];
}

/** 로컬 대화 기록 폴더 하나를 요약한다. 파일은 상대경로 순으로 정렬하고 대화 수, 전체 크기, 마지막 수정 시각을 센다. */
export function summarizeConversations(localDir: string, shadowKey: string, session: LegacySession | undefined, files: MigrationFile[]): LocalConversations {
    const sorted = [...files].sort((a, b) => compareText(a.relativePath, b.relativePath));
    const conversationCount = sorted.filter(isConversationTranscript).length;
    const totalBytes = sorted.reduce((sum, file) => sum + file.size, 0);
    const lastModifiedMs = sorted.reduce((latest, file) => Math.max(latest, file.mtimeMs), 0);
    return { localDir, shadowKey, session, files: sorted, conversationCount, totalBytes, lastModifiedMs };
}

/**
 * 기록 안의 cwd 값을 모두 찾는다(중복 제외). 값은 JSON 문자열로 풀어서 반환한다.
 * 문자열 안에서 줄바꿈을 만나면 cwd 값이 아니므로 건너뛴다.
 */
export function collectCwdValues(bytes: Uint8Array): string[] {
    const source = toBuffer(bytes);
    const values = new Set<string>();
    for (let at = source.indexOf(CWD_PREFIX); at !== -1; at = source.indexOf(CWD_PREFIX, at + CWD_PREFIX.length)) {
        const open = at + CWD_PREFIX.length - 1;
        const close = closingQuote(source, open + 1);
        if (close === -1) {
            continue;
        }
        try {
            const value: unknown = JSON.parse(source.toString(UTF8, open, close + 1));
            if (typeof value === 'string') {
                values.add(value);
            }
        } catch {
            // JSON 문자열이 아니면 cwd 값이 아니다.
        }
    }
    return [...values];
}

/**
 * 바꿀 cwd 값. 이 대화 기록 폴더를 만든 작업 폴더, 곧 이름표가 폴더 이름과 같은 값과 옛 shadow 경로다.
 * 기록된 shadow 경로와 CLI 가 실제로 쓴 경로가 드라이브 문자 대소문자나 짧은 이름으로 다를 수 있어 이름표로도 맞춘다.
 */
export function cwdValuesToRewrite(values: string[], localDirName: string, shadowPath: string | undefined): string[] {
    return values.filter((value) => value === shadowPath || projectDirName(value) === localDirName);
}

/**
 * 기록 안의 `"cwd":"<fromCwd>"` 를 모두 `"cwd":"<toCwd>"` 로 바꾼다. CLI 는 JSON.stringify 로 기록하므로 값은 같은 방식으로 인코딩한다.
 * UTF-8 은 한 글자의 중간에서 ASCII 바이트(`"`)로 시작하는 일치가 생기지 않으므로 바이트 단위로 바꿔도 정확하다.
 * 줄을 JSON 으로 풀었다 다시 쓰지 않아 나머지 내용은 바이트 그대로 유지된다. 바꿀 것이 없으면 입력을 그대로 반환한다.
 */
export function rewriteCwd(bytes: Uint8Array, fromCwd: string, toCwd: string): { bytes: Uint8Array; replaced: number } {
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

/** 여러 cwd 값을 차례로 바꾼다. 바꾼 횟수의 합을 함께 반환한다. */
export function rewriteCwdValues(bytes: Uint8Array, fromValues: string[], toCwd: string): { bytes: Uint8Array; replaced: number } {
    return fromValues.reduce((result, fromCwd) => {
        const next = rewriteCwd(result.bytes, fromCwd, toCwd);
        return { bytes: next.bytes, replaced: result.replaced + next.replaced };
    }, { bytes, replaced: 0 });
}

/** 원격 대화 기록 폴더 안의 파일 경로. */
export function remoteFilePath(remoteDir: string, relativePath: string): string {
    return posix.join(remoteDir, ...relativePath.split(RELATIVE_SEPARATOR));
}

/** 내용의 해시. 원격에서 다시 읽은 내용을 올린 내용과 비교하는 데 쓴다. 큰 기록을 두 벌 들고 있지 않아도 된다. */
export function contentDigest(bytes: Uint8Array): string {
    return createHash(DIGEST_ALGORITHM).update(bytes).digest('hex');
}

/** 읽은 뒤 파일이 바뀌지 않았는지 확인한다. 바뀌었거나 없어졌으면 지우지 않는다. */
export function isUnchanged(before: MigrationFile, after: Pick<MigrationFile, 'size' | 'mtimeMs'> | undefined): boolean {
    return after !== undefined && after.size === before.size && after.mtimeMs === before.mtimeMs;
}

/** PC 에서 지워도 되는 결과인지. 원격에 같은 내용이 있다고 확인한 파일만 지운다. */
export function isSafeToDelete(outcome: FileOutcome): boolean {
    return outcome === 'moved' || outcome === 'present';
}

/** 파일별 결과를 요약한다. */
export function summarizeOutcomes(outcomes: { relativePath: string; outcome: FileOutcome }[]): MigrationResult {
    return {
        moved: outcomes.filter((item) => isSafeToDelete(item.outcome)).length,
        kept: outcomes.filter((item) => item.outcome === 'conflict' || item.outcome === 'changed').map((item) => item.relativePath),
        failed: outcomes.filter((item) => item.outcome === 'failed').map((item) => item.relativePath),
    };
}

/** 이미 끝난 이전에서 일부러 PC 에 남긴 파일만 있는 폴더인지. 그런 폴더는 다시 할 일로 보이지 않는다. */
export function isSettled(conversations: LocalConversations, finished: FinishedMigration | undefined): boolean {
    if (!finished || conversations.files.length === 0) {
        return false;
    }
    const kept = new Set(finished.kept);
    return conversations.files.every((file) => kept.has(file.relativePath));
}

/** 끝난 이전 기록 파일을 읽는다. 형식이 다른 항목은 뺀다. */
export function parseFinishedMigrations(text: string): FinishedMigration[] {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return [];
    }
    const finished = (value as { finished?: unknown } | null)?.finished;
    if (!Array.isArray(finished)) {
        return [];
    }
    return finished.filter((entry): entry is FinishedMigration => {
        const item = entry as FinishedMigration | null;
        return typeof item?.localDir === 'string' && Number.isFinite(item.finishedAt) && Array.isArray(item.kept) && item.kept.every((path) => typeof path === 'string');
    });
}

/** 끝난 이전 기록에 하나를 더한다. 같은 폴더의 기록은 바꾼다. */
export function recordFinished(list: FinishedMigration[], entry: FinishedMigration): FinishedMigration[] {
    return [...list.filter((item) => item.localDir !== entry.localDir), entry];
}

function isConversationTranscript(file: MigrationFile): boolean {
    return !file.relativePath.includes(RELATIVE_SEPARATOR) && file.relativePath.endsWith(TRANSCRIPT_EXTENSION);
}

function driveCaseVariants(value: string): string[] {
    const drive = DRIVE_PATH.exec(value)?.[1];
    if (!drive) {
        return [value];
    }
    const rest = value.slice(drive.length);
    return [value, `${drive.toUpperCase()}${rest}`, `${drive.toLowerCase()}${rest}`];
}

/** 문자열 시작 따옴표 다음부터 닫는 따옴표 위치를 찾는다. 역슬래시 다음 글자는 건너뛴다. 줄이 끝나면 -1. */
function closingQuote(source: Buffer, from: number): number {
    for (let index = from; index < source.length; index += 1) {
        const byte = source[index];
        if (byte === BACKSLASH) {
            index += 1;
            continue;
        }
        if (byte === QUOTE) {
            return index;
        }
        if (byte === NEWLINE) {
            return -1;
        }
    }
    return -1;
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

function compareText(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}
