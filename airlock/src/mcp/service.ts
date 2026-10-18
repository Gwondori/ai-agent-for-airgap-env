/**
 * 프록시 MCP 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 */

import { timingSafeEqual } from 'node:crypto';
import { posix, win32 } from 'node:path';

import { EXEC_PROTOCOL_VERSION } from 'airlock-common/exec';
import type { ExecRequest, ExecResult } from 'airlock-common/exec';

import type { BashArgs, PathResolution, RemoteContext, ServerEndpoint, ToolOutput } from './model';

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
    const limited = text.length > MAX_TOOL_OUTPUT_CHARS ? `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n${OUTPUT_TRUNCATED_NOTE}` : text;
    return { text: limited, isError: result.timedOut || result.signal !== null || result.exitCode !== 0 };
}

/** --mcp-config 로 넘길 MCP 설정을 만든다. 토큰은 Authorization 헤더로 전달된다. */
export function buildMcpConfig(endpoint: ServerEndpoint): object {
    return {
        mcpServers: {
            [SERVER_NAME]: {
                type: 'http',
                url: `http://${LOOPBACK_HOST}:${endpoint.port}${MCP_PATH}`,
                headers: { Authorization: `${BEARER_PREFIX}${endpoint.token}` },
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
