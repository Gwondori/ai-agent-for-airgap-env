/**
 * 프록시 MCP 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 */

import { timingSafeEqual } from 'node:crypto';
import { posix, win32 } from 'node:path';

import { EXEC_PROTOCOL_VERSION } from 'airlock-common/claude-code/exec';
import type { ExecRequest, ExecResult, RipgrepRequest } from 'airlock-common/claude-code/exec';

import type { BashArgs, EditResult, GrepArgs, GrepOutputMode, PathResolution, ReadCheck, RemoteContext, ServerEndpoint, ToolOutput } from './model';

/** CLI 에 등록되는 MCP 서버 이름. 툴은 mcp__airlock__<툴이름> 으로 표시된다. */
export const SERVER_NAME = 'airlock';
/** MCP 엔드포인트 경로. */
export const MCP_PATH = '/mcp';
/** 서버가 바인딩하는 주소. 외부 접근을 막기 위해 루프백만 사용한다. */
export const LOOPBACK_HOST = '127.0.0.1';
/** offset/limit 이 없을 때 Read 가 반환하는 최대 줄 수. 내장 Read 툴과 같다. */
export const DEFAULT_READ_LIMIT = 2000;
/** Read 결과에서 한 줄의 최대 길이. 넘으면 잘라낸다. */
export const MAX_LINE_LENGTH = 2000;
/** Bash 기본 시간 제한. 내장 Bash 툴과 같다. */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
/** Bash 최대 시간 제한. 내장 Bash 툴과 같다. */
export const MAX_BASH_TIMEOUT_MS = 600_000;
/** 툴 결과로 돌려주는 최대 문자 수. 내장 Bash 툴과 같다. */
export const MAX_TOOL_OUTPUT_CHARS = 30_000;
/** airlock-remote 가 stdout, stderr 각각 보관하는 최대 바이트 수. */
export const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;

const BEARER_PREFIX = 'Bearer ';
const LINE_NUMBER_WIDTH = 6;
const BINARY_SAMPLE_BYTES = 8192;
const NUL_BYTE = 0;
const HOME_PREFIX = '~';
const POSIX_ROOT = '/';
const PARENT_DIR = '..';
const BACKSLASH = /\\/g;
const LINE_BREAK = /\r?\n/;
const TRUNCATED_MARK = '... [truncated]';
const OUTPUT_TRUNCATED_NOTE = '[output truncated]';
const NO_OUTPUT_NOTE = '(no output)';
const CRLF = '\r\n';
const LINE_BREAK_GLOBAL = /\r?\n/g;
const COUNT_SEPARATOR = ':';
/** Grep output_mode 기본값. 내장 Grep 툴과 같다. */
export const DEFAULT_GREP_MODE: GrepOutputMode = 'files_with_matches';
/** rg 공통 인자. 사용자 rg 설정을 무시하고, 숨김 파일은 포함하되 .git 은 제외한다. .gitignore 는 따른다. */
const RG_COMMON_ARGS: readonly string[] = ['--no-config', '--hidden', '--glob', '!.git'];
/** Grep 이 한 줄에서 보여주는 최대 문자 수. 내장 Grep 툴과 같다. */
const RG_MAX_COLUMNS = 500;
/** airlock-remote 를 쓸 수 없을 때 안내하는 설치 방법. */
const REMOTE_SETUP_HINT = 'Tell the user to install airlock-remote.vsix in this remote window (Extensions: Install from VSIX..., then "Show Local" to pick the local file) and run "Developer: Reload Window". Do not try to work around this with other tools.';

/** Glob 이 반환하는 최대 파일 수. 내장 Glob 툴과 같다. */
export const GLOB_RESULT_LIMIT = 100;
/** Grep head_limit 기본값. 내장 Grep 툴과 같다. */
export const DEFAULT_GREP_HEAD_LIMIT = 250;
/**
 * Glob, Grep 의 원격 rg 실행 시간 제한. Bash 기본 시간 제한과 같다.
 * 큰 저장소는 OS 파일 캐시가 비어 있으면 첫 내용 검색이 오래 걸린다 (관측: 20GB 저장소 46초, 캐시 후 0.3초).
 */
export const RIPGREP_TIMEOUT_MS = DEFAULT_BASH_TIMEOUT_MS;

function failure(error: string): PathResolution {
    return { ok: false, error };
}

function toPosixSeparators(value: string): string {
    return value.replace(BACKSLASH, posix.sep);
}

/** 경로가 shadow 디렉터리 자신이거나 그 하위이면 shadow 기준 상대경로를 반환한다. */
function relativeToShadow(raw: string, context: RemoteContext): string | undefined {
    const pathApi = context.windows ? win32 : posix;
    if (!pathApi.isAbsolute(raw)) {
        return undefined;
    }
    const rel = pathApi.relative(context.shadowPath, raw);
    if (rel.split(pathApi.sep)[0] === PARENT_DIR || pathApi.isAbsolute(rel)) {
        return undefined;
    }
    return rel;
}

/**
 * CLI 가 넘긴 경로를 원격 POSIX 절대경로로 변환한다.
 * 원격 절대경로, 원격 프로젝트 루트 기준 상대경로, shadow 하위 경로(로컬 표기)를 받는다.
 */
export function resolveRemotePath(input: string, context: RemoteContext): PathResolution {
    const raw = input.trim();
    if (raw === '') {
        return failure('file_path is empty.');
    }
    const shadowRelative = relativeToShadow(raw, context);
    if (shadowRelative !== undefined) {
        return { ok: true, path: posix.join(context.remoteRoot, toPosixSeparators(shadowRelative)) };
    }
    if (raw.startsWith(HOME_PREFIX)) {
        return failure(`'~' is not expanded. Use an absolute remote path such as ${context.remoteRoot}/...`);
    }
    if (raw.startsWith(POSIX_ROOT)) {
        return { ok: true, path: posix.normalize(raw) };
    }
    if (win32.isAbsolute(raw)) {
        return failure(`${raw} is a local path outside the Airlock shadow directory. Use a remote POSIX path such as ${context.remoteRoot}/...`);
    }
    return { ok: true, path: posix.join(context.remoteRoot, toPosixSeparators(raw)) };
}

/** 앞부분에 NUL 바이트가 있으면 바이너리 파일로 판단한다. */
export function isBinary(bytes: Uint8Array): boolean {
    return bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(NUL_BYTE);
}

function truncateLine(line: string): string {
    return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}${TRUNCATED_MARK}` : line;
}

/** 파일 내용을 내장 Read 툴과 같은 줄 번호 형식(cat -n)으로 만든다. offset 은 1부터 시작한다. */
export function renderRead(bytes: Uint8Array, offset?: number, limit?: number): ToolOutput {
    if (bytes.length === 0) {
        return { text: 'The file is empty.', isError: false };
    }
    if (isBinary(bytes)) {
        return { text: 'The file looks binary and cannot be shown as text.', isError: true };
    }
    const lines = new TextDecoder('utf-8').decode(bytes).split(LINE_BREAK);
    if (lines[lines.length - 1] === '') {
        lines.pop();
    }
    const start = (offset ?? 1) - 1;
    if (start >= lines.length) {
        return { text: `offset ${offset} is beyond the end of the file (${lines.length} lines).`, isError: true };
    }
    const selected = lines.slice(start, start + (limit ?? DEFAULT_READ_LIMIT));
    const body = selected.map((line, index) => `${String(start + index + 1).padStart(LINE_NUMBER_WIDTH)}\t${truncateLine(line)}`).join('\n');
    const end = start + selected.length;
    const partial = start > 0 || end < lines.length;
    return { text: partial ? `${body}\n\n(lines ${start + 1}-${end} of ${lines.length})` : body, isError: false };
}

/** Bash 툴 입력을 airlock-remote 실행 요청으로 만든다. 작업 디렉터리는 항상 원격 프로젝트 루트다. */
export function buildExecRequest(args: BashArgs, context: RemoteContext): ExecRequest {
    const timeout = args.timeout ?? DEFAULT_BASH_TIMEOUT_MS;
    return {
        version: EXEC_PROTOCOL_VERSION,
        command: args.command,
        cwd: context.remoteRoot,
        timeoutMs: Math.min(Math.max(timeout, 1), MAX_BASH_TIMEOUT_MS),
        maxOutputBytes: MAX_EXEC_OUTPUT_BYTES,
    };
}

/**
 * 실행 결과를 툴 출력으로 만든다. stdout, stderr 순으로 붙이고 종료 상태를 덧붙인다.
 * 종료 코드가 0 이 아니거나 시간 제한으로 종료되면 오류로 표시한다.
 */
export function renderExec(result: ExecResult): ToolOutput {
    if (result.error !== undefined) {
        return { text: `Failed to run the command on the remote host: ${result.error}`, isError: true };
    }
    const parts: string[] = [];
    if (result.stdout !== '') {
        parts.push(result.stdout.trimEnd());
    }
    if (result.stderr !== '') {
        parts.push(result.stderr.trimEnd());
    }
    if (result.truncated) {
        parts.push(OUTPUT_TRUNCATED_NOTE);
    }
    if (result.timedOut) {
        parts.push('Command timed out and was terminated.');
    } else if (result.signal !== null) {
        parts.push(`Terminated by signal ${result.signal}.`);
    } else if (result.exitCode !== 0) {
        parts.push(`Exit code ${result.exitCode}`);
    }
    const text = parts.length > 0 ? parts.join('\n') : NO_OUTPUT_NOTE;
    return { text: limitOutput(text), isError: result.timedOut || result.signal !== null || result.exitCode !== 0 };
}

/** 툴 결과를 최대 문자 수로 자른다. */
function limitOutput(text: string): string {
    return text.length > MAX_TOOL_OUTPUT_CHARS ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n${OUTPUT_TRUNCATED_NOTE}` : text;
}

/** airlock-remote 를 호출하지 못했을 때의 오류 메시지. 사용자가 할 일을 함께 안내한다. */
export function remoteUnavailableMessage(detail: string): string {
    return `airlock-remote is not available on the remote host (${detail}). ${REMOTE_SETUP_HINT}`;
}

function countOccurrences(text: string, search: string): number {
    let count = 0;
    for (let index = text.indexOf(search); index !== -1; index = text.indexOf(search, index + search.length)) {
        count++;
    }
    return count;
}

function editFailure(error: string): EditResult {
    return { ok: false, error };
}

/**
 * 파일 내용에 Edit 를 적용한다. 문자열은 정규식이 아니라 그대로 비교한다.
 * 파일이 CRLF 를 쓰고 old_string 이 LF 로만 되어 있으면 CRLF 로 바꿔 다시 찾는다.
 */
export function applyEdit(text: string, oldString: string, newString: string, replaceAll: boolean): EditResult {
    if (oldString === newString) {
        return editFailure('No changes to make: old_string and new_string are exactly the same.');
    }
    if (oldString === '') {
        return editFailure('Cannot create new file - file already exists. Use a non-empty old_string to edit it, or Write to replace it.');
    }
    let search = oldString;
    let replacement = newString;
    let count = countOccurrences(text, search);
    if (count === 0 && text.includes(CRLF) && !oldString.includes(CRLF)) {
        search = oldString.replace(LINE_BREAK_GLOBAL, CRLF);
        replacement = newString.replace(LINE_BREAK_GLOBAL, CRLF);
        count = countOccurrences(text, search);
    }
    if (count === 0) {
        return editFailure(`String to replace not found in file.\nString: ${oldString}`);
    }
    if (count > 1 && !replaceAll) {
        return editFailure(`Found ${count} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${oldString}`);
    }
    if (replaceAll) {
        return { ok: true, text: text.split(search).join(replacement), count };
    }
    const index = text.indexOf(search);
    return { ok: true, text: `${text.slice(0, index)}${replacement}${text.slice(index + search.length)}`, count };
}

/**
 * Read 로 읽은 파일과 그때의 수정 시각을 기록한다. 내장 툴처럼 읽지 않은 파일이나 읽은 뒤 바뀐 파일을 덮어쓰지 않게 한다.
 * 프록시 서버는 stateless 이므로 기록은 서버(창) 단위로 공유된다.
 */
export class ReadTracker {
    private readonly reads = new Map<string, number>();

    record(path: string, mtime: number): void {
        this.reads.set(path, mtime);
    }

    check(path: string, mtime: number): ReadCheck {
        const recorded = this.reads.get(path);
        if (recorded === undefined) {
            return 'not-read';
        }
        return recorded === mtime ? 'ok' : 'modified';
    }
}

/** 읽은 뒤 쓰기 확인 실패 메시지. */
export function readCheckMessage(check: Exclude<ReadCheck, 'ok'>): string {
    return check === 'not-read'
        ? 'File has not been read yet. Read it first with mcp__airlock__Read before writing to it.'
        : 'File has been modified since read, either by the user or by another tool. Read it again before attempting to write it.';
}

/** Write 결과 문구. */
export function writeResultText(path: string, created: boolean): string {
    return created ? `File created successfully at: ${path}` : `The file ${path} has been updated successfully.`;
}

/** Edit 결과 문구. */
export function editResultText(path: string, count: number): string {
    return count > 1 ? `The file ${path} has been updated successfully (${count} occurrences replaced).` : `The file ${path} has been updated successfully.`;
}

/** rg 실행 요청을 만든다. */
export function buildRipgrepRequest(args: string[], cwd: string): RipgrepRequest {
    return { version: EXEC_PROTOCOL_VERSION, args, cwd, timeoutMs: RIPGREP_TIMEOUT_MS, maxOutputBytes: MAX_EXEC_OUTPUT_BYTES };
}

/** Glob 용 rg 인자. 최근 수정 파일이 먼저 오도록 정렬한다. */
export function buildGlobArgs(pattern: string, base: string): string[] {
    return [...RG_COMMON_ARGS, '--files', '--sortr', 'modified', '--glob', pattern, '--', base];
}

/** Grep 용 rg 인자. 패턴은 --regexp 로 넘겨 '-' 로 시작해도 옵션으로 해석되지 않게 한다. */
export function buildGrepArgs(args: GrepArgs, searchPath: string): string[] {
    const mode = args.output_mode ?? DEFAULT_GREP_MODE;
    const rg = [...RG_COMMON_ARGS, '--max-columns', String(RG_MAX_COLUMNS)];
    if (mode === 'files_with_matches') {
        rg.push('--files-with-matches', '--sortr', 'modified');
    } else if (mode === 'count') {
        rg.push('--count', '--with-filename');
    } else {
        rg.push('--with-filename');
        if (args['-n'] ?? true) {
            rg.push('--line-number');
        }
        const context = args['-C'] ?? args.context;
        if (context !== undefined) {
            rg.push('--context', String(context));
        } else {
            if (args['-A'] !== undefined) {
                rg.push('--after-context', String(args['-A']));
            }
            if (args['-B'] !== undefined) {
                rg.push('--before-context', String(args['-B']));
            }
        }
    }
    if (args['-i']) {
        rg.push('--ignore-case');
    }
    if (args.multiline) {
        rg.push('--multiline', '--multiline-dotall');
    }
    if (args.type) {
        rg.push('--type', args.type);
    }
    if (args.glob) {
        rg.push('--glob', args.glob);
    }
    rg.push('--regexp', args.pattern, '--', searchPath);
    return rg;
}

/** rg 실행 자체가 실패했으면 툴 오류를 반환한다. 종료 코드 1(일치 없음)과 일부 결과가 있는 2 는 실패로 보지 않는다. */
function ripgrepFailure(result: ExecResult): ToolOutput | undefined {
    if (result.error !== undefined) {
        return { text: `Failed to search on the remote host: ${result.error}`, isError: true };
    }
    if (result.timedOut) {
        return { text: 'Search timed out and was terminated. Use a more specific path or pattern.', isError: true };
    }
    if (result.signal !== null) {
        return { text: `Search was terminated by signal ${result.signal}.`, isError: true };
    }
    if (result.exitCode !== 0 && result.exitCode !== 1 && result.stdout.trim() === '') {
        return { text: `ripgrep failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`, isError: true };
    }
    return undefined;
}

export function outputLines(stdout: string): string[] {
    return stdout.split(LINE_BREAK).filter((line) => line !== '');
}

function withTruncationNote(text: string, result: ExecResult): string {
    return limitOutput(result.truncated ? `${text}\n${OUTPUT_TRUNCATED_NOTE}` : text);
}

/** Glob 결과를 툴 출력으로 만든다. 결과가 많으면 앞의 GLOB_RESULT_LIMIT 개만 남긴다. */
export function renderGlob(result: ExecResult): ToolOutput {
    const failed = ripgrepFailure(result);
    if (failed) {
        return failed;
    }
    const files = outputLines(result.stdout);
    if (files.length === 0) {
        return { text: 'No files found', isError: false };
    }
    const shown = files.slice(0, GLOB_RESULT_LIMIT);
    const note = files.length > GLOB_RESULT_LIMIT ? `\n(Results are truncated. Consider using a more specific path or pattern.)` : '';
    return { text: withTruncationNote(`${shown.join('\n')}${note}`, result), isError: false };
}

/** offset 만큼 건너뛰고 headLimit 개를 남긴다. headLimit 이 0 이면 제한하지 않는다. */
export function paginate<T>(items: readonly T[], offset: number, headLimit: number): { items: T[]; truncated: boolean } {
    const rest = items.slice(offset);
    if (headLimit === 0 || rest.length <= headLimit) {
        return { items: rest, truncated: false };
    }
    return { items: rest.slice(0, headLimit), truncated: true };
}

/** Grep 결과를 출력 형식에 맞춰 툴 출력으로 만든다. */
export function renderGrep(result: ExecResult, args: GrepArgs): ToolOutput {
    const failed = ripgrepFailure(result);
    if (failed) {
        return failed;
    }
    const mode = args.output_mode ?? DEFAULT_GREP_MODE;
    const offset = args.offset ?? 0;
    const headLimit = args.head_limit ?? DEFAULT_GREP_HEAD_LIMIT;
    const entries = outputLines(result.stdout);
    if (entries.length === 0) {
        return { text: mode === 'files_with_matches' ? 'No files found' : 'No matches found', isError: false };
    }
    const page = paginate(entries, offset, headLimit);
    const pagination = page.truncated ? `\n\n[Showing results with pagination = limit: ${headLimit}, offset: ${offset}]` : '';
    let text: string;
    if (mode === 'files_with_matches') {
        text = `Found ${entries.length} file${entries.length === 1 ? '' : 's'}\n${page.items.join('\n')}`;
    } else if (mode === 'count') {
        const total = entries.reduce((sum, line) => sum + (Number(line.slice(line.lastIndexOf(COUNT_SEPARATOR) + 1)) || 0), 0);
        text = `${page.items.join('\n')}\n\nFound ${total} total occurrence${total === 1 ? '' : 's'} across ${entries.length} file${entries.length === 1 ? '' : 's'}.`;
    } else {
        text = page.items.join('\n');
    }
    return { text: withTruncationNote(`${text}${pagination}`, result), isError: false };
}

/** 프록시 서버의 기준 URL. MCP 와 훅이 같은 서버를 쓴다. */
export function serverBaseUrl(port: number): string {
    return `http://${LOOPBACK_HOST}:${port}`;
}

/** Authorization 헤더 값. */
export function bearerHeader(token: string): string {
    return `${BEARER_PREFIX}${token}`;
}

/** --mcp-config 로 넘길 MCP 설정을 만든다. 토큰은 Authorization 헤더로 전달된다. */
export function buildMcpConfig(endpoint: ServerEndpoint): object {
    return {
        mcpServers: {
            [SERVER_NAME]: {
                type: 'http',
                url: `${serverBaseUrl(endpoint.port)}${MCP_PATH}`,
                headers: { Authorization: bearerHeader(endpoint.token) },
            },
        },
    };
}

/** Authorization 헤더가 토큰과 일치하는지 일정 시간 비교로 확인한다. */
export function isAuthorized(header: string | undefined, token: string): boolean {
    if (header === undefined || !header.startsWith(BEARER_PREFIX)) {
        return false;
    }
    const given = Buffer.from(header.slice(BEARER_PREFIX.length));
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
}
