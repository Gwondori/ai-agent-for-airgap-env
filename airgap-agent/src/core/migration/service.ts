/**
 * 대화 기록 이전 공용 로직. Claude Code 와 Codex 이전이 함께 쓴다. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 이전 원칙: 원격에 올린 뒤 다시 읽어 같음을 확인하고, 그사이 PC 의 파일이 바뀌지 않았을 때만 PC 에서 지운다.
 * 원격에 다른 내용의 같은 파일이 있으면 덮어쓰지 않고 PC 에 남긴다.
 */

import { createHash } from 'node:crypto';
import type { posix } from 'node:path';

import type { BackupAgent, FileOutcome, FinishedMigration, MigrationFile, MigrationResult } from './model';

/** 원격에 올리는 동안 쓰는 임시 파일 이름 끝. 다 올린 뒤 이름을 바꿔, 중간에 멈춰도 불완전한 기록이 대화로 보이지 않게 한다. */
export const UPLOAD_SUFFIX = '.airgap-upload';
/** 끝난 이전 기록 파일 형식 버전. */
export const FINISHED_LIST_VERSION = 1;
/** 이전 잠금 파일 이름 길이. 묶음 ID 의 해시 앞부분을 쓴다. */
const LOCK_NAME_LENGTH = 16;
const DIGEST_ALGORITHM = 'sha256';
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const NEWLINE = 0x0a;
/** node:path 의 posix·win32 와 같은 경로 함수 묶음. 테스트에서 다른 OS 경로 규칙을 넘기려고 받는다. */
type PathApi = typeof posix;
/** Windows 파일 이름에 쓸 수 없는 글자와 제어 문자, 끝의 점·공백, 예약된 이름. 맥·리눅스에서도 같은 이름을 쓰도록 모두 바꾼다. */
const UNSAFE_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const TRAILING_DOTS_AND_SPACES = /[. ]+$/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const NAME_REPLACEMENT = '_';
/** 사용자가 설정에 적은 홈 폴더 표시. */
const HOME_PREFIX = '~';

/** 내용의 해시. 원격에서 다시 읽은 내용을 올린 내용과 비교하는 데 쓴다. 큰 기록을 두 벌 들고 있지 않아도 된다. */
export function contentDigest(bytes: Uint8Array): string {
    return createHash(DIGEST_ALGORITHM).update(bytes).digest('hex');
}

/** 묶음 ID 로 만든 이전 잠금 파일 이름(확장자 제외). */
export function lockName(id: string): string {
    return createHash(DIGEST_ALGORITHM).update(id).digest('hex').slice(0, LOCK_NAME_LENGTH);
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

/** 이미 끝난 이전에서 일부러 PC 에 남긴 파일만 있는 묶음인지. 그런 묶음은 다시 할 일로 보이지 않는다. */
export function isSettled(files: Pick<MigrationFile, 'relativePath'>[], finished: FinishedMigration | undefined): boolean {
    if (!finished || files.length === 0) {
        return false;
    }
    const kept = new Set(finished.kept);
    return files.every((file) => kept.has(file.relativePath));
}

/** 끝난 이전 기록 파일을 읽는다. 형식이 다른 항목은 뺀다. 0.1.3 까지 쓴 `localDir` 항목 이름도 읽는다. */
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
    const list: FinishedMigration[] = [];
    for (const entry of finished) {
        const item = entry as { id?: unknown; localDir?: unknown; finishedAt?: unknown; kept?: unknown } | null;
        const id = item?.id ?? item?.localDir;
        if (typeof id === 'string' && Number.isFinite(item?.finishedAt) && Array.isArray(item?.kept) && item.kept.every((path) => typeof path === 'string')) {
            list.push({ id, finishedAt: item.finishedAt as number, kept: item.kept as string[] });
        }
    }
    return list;
}

/** 끝난 이전 기록에 하나를 더한다. 같은 묶음의 기록은 바꾼다. */
export function recordFinished(list: FinishedMigration[], entry: FinishedMigration): FinishedMigration[] {
    return [...list.filter((item) => item.id !== entry.id), entry];
}

/** Uint8Array 를 복사 없이 Buffer 로 본다. */
export function toBuffer(bytes: Uint8Array): Buffer {
    return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * JSON 문자열 시작 따옴표 다음(from)부터 닫는 따옴표 위치를 찾는다. 역슬래시 다음 글자는 건너뛴다.
 * JSONL 기록의 문자열은 줄을 넘지 않으므로 줄이 끝나면 -1.
 */
export function closingQuote(source: Buffer, from: number): number {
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

/** 파일·폴더 이름 하나를 어느 OS 에서나 쓸 수 있게 바꾼다. 빈 이름과 `.`, `..` 도 바꾼다. */
export function safeNameSegment(name: string): string {
    let safe = name.replace(UNSAFE_NAME_CHARS, NAME_REPLACEMENT).replace(TRAILING_DOTS_AND_SPACES, NAME_REPLACEMENT);
    if (safe === '' || safe === '.' || safe === '..') {
        safe = NAME_REPLACEMENT;
    }
    return RESERVED_NAME.test(safe) ? `${safe}${NAME_REPLACEMENT}` : safe;
}

/** 백업 폴더 안에서 묶음 하나의 사본을 둘 폴더 경로 구간. `<호스트>/<원격 경로 구간...>/<에이전트>` 이다. */
export function backupSegments(host: string, remotePath: string, agent: BackupAgent): string[] {
    const parts = remotePath.split('/').filter((part) => part.length > 0).map(safeNameSegment);
    return [safeNameSegment(host), ...parts, agent];
}

/** 같은 이름의 다른 사본이 있을 때 쓸 이름. `a.jsonl` 은 `a.1.jsonl` 이 된다. */
export function numberedFileName(name: string, number: number, pathApi: PathApi): string {
    const extension = pathApi.extname(name);
    return `${name.slice(0, name.length - extension.length)}.${number}${extension}`;
}

/**
 * 설정의 백업 폴더 값을 PC 의 절대경로로 바꾼다. 비었으면 undefined.
 * `~` 로 시작하면 홈 폴더 기준으로 본다. 절대경로가 아니면 쓰지 않고 undefined.
 */
export function resolveBackupFolder(value: unknown, home: string, pathApi: PathApi): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    if (trimmed === '') {
        return undefined;
    }
    if (trimmed === HOME_PREFIX || trimmed.startsWith(`${HOME_PREFIX}/`) || trimmed.startsWith(`${HOME_PREFIX}\\`)) {
        return pathApi.join(home, trimmed.slice(HOME_PREFIX.length));
    }
    return pathApi.isAbsolute(trimmed) ? pathApi.normalize(trimmed) : undefined;
}
