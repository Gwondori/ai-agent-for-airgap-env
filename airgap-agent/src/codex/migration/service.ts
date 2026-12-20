/**
 * Codex 대화 기록 이전 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 로컬 Codex 는 대화를 `<Codex 홈>/sessions/<년>/<월>/<일>/rollout-<시각>-<대화 ID>.jsonl` 에 남기고, 오래된 대화는 zstd 로 압축(`.jsonl.zst`)한다.
 * 보관한 대화는 `<Codex 홈>/archived_sessions/` 에 있다. 원격 Codex 홈의 같은 상대경로로 옮기면 원격 Codex 가 같은 대화로 읽는다.
 *
 * macOS·Linux 의 옛 Airlock 대화는 작업 폴더(cwd)가 이미 원격 경로라 바이트 그대로 옮긴다. Windows 의 옛 Airlock 대화는
 * 로컬 CLI 가 POSIX 경로를 받지 않아 cwd 등에 shadow 경로(`C:\...\shadows\<shadow 이름>`)가 들어 있으므로, 그 경로 값을 원격 경로로 바꿔 옮긴다.
 */

import { posix } from 'node:path';

import { CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';

import type { MigrationFile } from '../../core/migration/model';
import { closingQuote, toBuffer } from '../../core/migration/service';
import type { LegacySession } from '../../legacy/model';

import type { CodexConversations, CodexThread, InstalledCodexExtension, RolloutHeader } from './model';

/** 환경변수가 없을 때 Codex 가 쓰는 홈 아래 Codex 홈 이름. */
export const DEFAULT_CODEX_DIR_NAME = '.codex';
/** 대화 파일을 두는 Codex 홈 안의 폴더(보관하지 않은 대화, 보관한 대화). */
export const SESSION_DIRS = ['sessions', 'archived_sessions'];
/** 대화 이름 목록 파일. 줄마다 `{"id","thread_name","updated_at"}` 이다. */
export const SESSION_INDEX_FILE = 'session_index.jsonl';
/** zstd 로 압축한 대화 파일 끝. */
export const COMPRESSED_SUFFIX = '.zst';

/** 확장 설치 폴더 안의 공식 Codex 확장 폴더 이름 앞부분. 뒤에 버전과 플랫폼이 붙는다. */
const CODEX_EXTENSION_DIR_PREFIX = `${CODEX_EXTENSION_ID}-`;
const VERSION_SEPARATOR = '.';
const VERSION_NUMBER = /^\d+/;

const ROLLOUT_FILE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;
/** 옛 Airlock 이 Codex 에 등록한 원격 환경 ID. 뒤의 16자리 16진수가 shadow 이름이다(옛 코드 environmentIdFor). */
const LEGACY_ENVIRONMENT_ID = /^airlock-([0-9a-f]{16})$/;
const SESSION_META = 'session_meta';
const WORLD_STATE = 'world_state';
/** Windows 경로(드라이브 문자나 역슬래시로 시작). */
const WINDOWS_PATH = /^(?:[A-Za-z]:|\\)/;
const BACKSLASHES = /\\/g;
const RELATIVE_SEPARATOR = '/';
const GROUP_ID_PREFIX = 'codex';
const UTF8 = 'utf8';
const NEWLINE = 0x0a;
const QUOTE = 0x22;

/** 경로 연산 중 이 모듈이 쓰는 부분. 로컬 OS 에 따라 path.win32 나 path.posix 를 넘긴다. */
export interface PathApi {
    isAbsolute(value: string): boolean;
    join(...parts: string[]): string;
}

/** 로컬 Codex 홈 후보. 환경변수 CODEX_HOME 과 ~/.codex 다. 옛 방식에서 어느 쪽으로 실행했는지 알 수 없으므로 모두 찾아본다. */
export function localCodexHomes(envValue: string | undefined, home: string, pathApi: PathApi): string[] {
    const configured = envValue?.trim();
    return [...new Set([...(configured && pathApi.isAbsolute(configured) ? [configured] : []), pathApi.join(home, DEFAULT_CODEX_DIR_NAME)])];
}

/** 대화 파일 이름인지. */
export function isRolloutFileName(name: string): boolean {
    return ROLLOUT_FILE.test(name);
}

/** 대화 파일 이름의 대화 ID. 대화 파일이 아니면 undefined. */
export function threadIdFromFileName(name: string): string | undefined {
    return ROLLOUT_FILE.exec(name)?.[1]?.toLowerCase();
}

/** zstd 로 압축한 대화 파일인지. */
export function isCompressed(relativePath: string): boolean {
    return relativePath.endsWith(COMPRESSED_SUFFIX);
}

/** 압축하지 않은 이름. 압축 파일을 풀어 올릴 때 쓴다. */
export function uncompressedName(relativePath: string): string {
    return isCompressed(relativePath) ? relativePath.slice(0, -COMPRESSED_SUFFIX.length) : relativePath;
}

/** 원격에서 같은 대화로 보는 파일 이름들(압축한 것과 하지 않은 것). 원격 Codex 가 이어 가면 압축 파일을 풀어 다시 쓴다. */
export function rolloutVariants(relativePath: string): string[] {
    const plain = uncompressedName(relativePath);
    return [plain, `${plain}${COMPRESSED_SUFFIX}`];
}

/**
 * 대화 파일 머리말의 한 줄을 읽어 결과에 더한다. session_meta 에서 대화 ID 를, 첫 world_state 에서 옛 Airlock 원격 환경을 찾는다.
 * 첫 world_state 를 읽으면 끝낸다. JSON 이 아닌 줄은 건너뛴다.
 */
export function scanHeaderLine(line: string, header: RolloutHeader): RolloutHeader {
    if (header.done || (!line.includes(SESSION_META) && !line.includes(WORLD_STATE))) {
        return header;
    }
    let record: { type?: unknown; payload?: { id?: unknown; state?: { environments?: { environments?: unknown } } } };
    try {
        record = JSON.parse(line);
    } catch {
        return header;
    }
    if (record.type === SESSION_META) {
        return { ...header, threadId: typeof record.payload?.id === 'string' ? record.payload.id : header.threadId };
    }
    if (record.type !== WORLD_STATE) {
        return header;
    }
    const environments = record.payload?.state?.environments?.environments;
    const ids = environments && typeof environments === 'object' ? Object.keys(environments) : [];
    const shadowKey = ids.map((id) => LEGACY_ENVIRONMENT_ID.exec(id)?.[1]).find((key) => key !== undefined);
    return { ...header, shadowKey, done: true };
}

/** 대화 이름 목록을 읽는다. 같은 대화는 마지막 줄이 최신이다. 이름이 비면 이름이 없는 것으로 본다. */
export function parseThreadNames(text: string): Map<string, string> {
    const names = new Map<string, string>();
    for (const line of text.split('\n')) {
        let entry: { id?: unknown; thread_name?: unknown };
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (typeof entry?.id !== 'string') {
            continue;
        }
        if (typeof entry.thread_name === 'string' && entry.thread_name.trim()) {
            names.set(entry.id, entry.thread_name);
        } else {
            names.delete(entry.id);
        }
    }
    return names;
}

/** 묶음 ID. 같은 원격 폴더의 대화라도 로컬 Codex 홈이 다르면 따로 옮긴다. */
export function codexGroupId(codexHome: string, shadowKey: string): string {
    return `${GROUP_ID_PREFIX}:${shadowKey}:${codexHome}`;
}

/** 찾은 대화를 로컬 Codex 홈과 shadow 이름별로 묶는다. 대화는 상대경로 순으로 정렬한다. */
export function groupThreads(found: { codexHome: string; shadowKey: string; thread: CodexThread }[], sessions: LegacySession[]): CodexConversations[] {
    const sessionByKey = new Map(sessions.map((session) => [session.dirName, session]));
    const groups = new Map<string, CodexConversations>();
    for (const { codexHome, shadowKey, thread } of found) {
        const id = codexGroupId(codexHome, shadowKey);
        let group = groups.get(id);
        if (!group) {
            group = { id, codexHome, shadowKey, session: sessionByKey.get(shadowKey), threads: [], totalBytes: 0, lastModifiedMs: 0 };
            groups.set(id, group);
        }
        group.threads.push(thread);
        group.totalBytes += thread.file.size;
        group.lastModifiedMs = Math.max(group.lastModifiedMs, thread.file.mtimeMs);
    }
    for (const group of groups.values()) {
        group.threads.sort((a, b) => compareText(a.file.relativePath, b.file.relativePath));
    }
    return [...groups.values()];
}

/**
 * 옛 shadow 경로나 그 아래 경로면 원격 경로로 바꾼 값을 반환한다. 아니면 undefined.
 * shadow 경로 앞부분은 짧은 이름(`WINS_G~1`)이나 드라이브 문자 대소문자가 다를 수 있어 `.../shadows/<shadow 이름>` 으로 끝나는 절대경로를 모두 받는다.
 * Windows 경로의 나머지 부분은 역슬래시를 `/` 로 바꾼다.
 */
export function shadowPathToRemote(value: string, shadowKey: string, remotePath: string): string | undefined {
    const match = shadowPrefix(shadowKey).exec(value);
    if (!match) {
        return undefined;
    }
    let rest = value.slice(match[0].length);
    if (WINDOWS_PATH.test(value)) {
        rest = rest.replace(BACKSLASHES, RELATIVE_SEPARATOR);
    }
    return rest ? posix.join(remotePath, rest) : remotePath;
}

/**
 * 기록 안의 JSON 문자열 값 중 옛 shadow 경로로 시작하는 값을 원격 경로로 바꾼다. 다른 문자열 속에 섞인 경로(명령, 출력)는 바꾸지 않는다.
 * shadow 이름이 들어 있는 줄만 문자열 단위로 훑고, 나머지 바이트는 그대로 둔다. 바꿀 것이 없으면 입력을 그대로 반환한다.
 */
export function rewriteShadowPaths(bytes: Uint8Array, shadowKey: string, remotePath: string): { bytes: Uint8Array; replaced: number } {
    const source = toBuffer(bytes);
    const key = Buffer.from(shadowKey, UTF8);
    const parts: Buffer[] = [];
    let start = 0;
    let replaced = 0;
    // keyAt 은 아직 지나치지 않은 다음 shadow 이름 위치다. 앞으로만 움직이므로 전체를 한 번 훑는 셈이다.
    let keyAt = source.indexOf(key);
    while (keyAt !== -1) {
        const lineStart = source.lastIndexOf(NEWLINE, keyAt) + 1;
        const newline = source.indexOf(NEWLINE, keyAt);
        const lineEnd = newline === -1 ? source.length : newline;
        for (let index = lineStart; index < lineEnd && keyAt !== -1 && keyAt < lineEnd; index += 1) {
            if (source[index] !== QUOTE) {
                continue;
            }
            const close = closingQuote(source, index + 1);
            if (close === -1) {
                break;
            }
            while (keyAt !== -1 && keyAt <= index) {
                keyAt = source.indexOf(key, keyAt + 1);
            }
            if (keyAt !== -1 && keyAt < close) {
                const next = rewrittenLiteral(source.toString(UTF8, index, close + 1), shadowKey, remotePath);
                if (next !== undefined) {
                    parts.push(source.subarray(start, index), Buffer.from(next, UTF8));
                    start = close + 1;
                    replaced += 1;
                }
            }
            index = close;
        }
        if (keyAt !== -1 && keyAt < lineEnd) {
            keyAt = lineEnd < source.length ? source.indexOf(key, lineEnd) : -1;
        }
    }
    if (replaced === 0) {
        return { bytes, replaced };
    }
    parts.push(source.subarray(start));
    return { bytes: Buffer.concat(parts), replaced };
}

/** 원격 Codex 홈 안의 파일 경로. */
export function remoteRolloutPath(remoteCodexHome: string, relativePath: string): string {
    return posix.join(remoteCodexHome, ...relativePath.split(RELATIVE_SEPARATOR));
}

/** 대화 하나를 MigrationFile 로 본 목록. 끝난 이전 기록과 비교하는 데 쓴다. */
export function threadFiles(conversations: CodexConversations): MigrationFile[] {
    return conversations.threads.map((thread) => thread.file);
}

function rewrittenLiteral(literal: string, shadowKey: string, remotePath: string): string | undefined {
    let value: unknown;
    try {
        value = JSON.parse(literal);
    } catch {
        return undefined;
    }
    const next = typeof value === 'string' ? shadowPathToRemote(value, shadowKey, remotePath) : undefined;
    return next === undefined ? undefined : JSON.stringify(next);
}

/** `<절대경로 앞부분>/shadows/<shadow 이름>` 으로 시작하는 값. 구분자는 `/`·`\` 모두, 대소문자는 구분하지 않는다. */
function shadowPrefix(shadowKey: string): RegExp {
    return new RegExp(`^(?:[A-Za-z]:)?[\\\\/][^\\r\\n]*?[\\\\/]shadows[\\\\/]${shadowKey}(?=$|[\\\\/])`, 'i');
}

function compareText(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}

/** 확장 설치 폴더 안의 폴더가 공식 Codex 확장의 것일 수 있는지(`openai.chatgpt-<버전>[-<플랫폼>]`). 대소문자를 구분하지 않는다. */
export function isCodexExtensionDirName(name: string): boolean {
    return name.toLowerCase().startsWith(CODEX_EXTENSION_DIR_PREFIX);
}

/** VS Code 가 지울 예정으로 표시한 확장 폴더 이름(확장 설치 폴더의 `.obsolete`, `{"<폴더 이름>": true}`). 읽을 수 없으면 빈 집합. */
export function parseObsolete(text: string | undefined): Set<string> {
    if (!text) {
        return new Set();
    }
    try {
        const value = JSON.parse(text) as unknown;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            return new Set();
        }
        return new Set(Object.entries(value).filter(([, marked]) => marked === true).map(([name]) => name));
    } catch {
        return new Set();
    }
}

/** 점으로 나눈 버전을 숫자로 비교한다. 각 부분의 숫자가 아닌 꼬리(`-preview` 등)는 무시하고, 없는 부분은 0 으로 본다. */
export function compareVersions(a: string, b: string): number {
    const left = a.split(VERSION_SEPARATOR);
    const right = b.split(VERSION_SEPARATOR);
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        const diff = versionPart(left[index]) - versionPart(right[index]);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

function versionPart(part: string | undefined): number {
    const digits = part?.match(VERSION_NUMBER)?.[0];
    return digits ? Number(digits) : 0;
}

/** 설치된 공식 Codex 확장 중 쓸 것. VS Code 가 지울 예정으로 표시한 폴더는 빼고 가장 높은 버전을 고른다. */
export function pickCodexExtension(found: InstalledCodexExtension[], obsolete: ReadonlySet<string>): InstalledCodexExtension | undefined {
    return found.filter((item) => !obsolete.has(item.dirName)).sort((a, b) => compareVersions(b.version, a.version))[0];
}
