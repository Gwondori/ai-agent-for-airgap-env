/**
 * 프록시 MCP 서버 경계. 루프백 HTTP 서버에서 토큰을 확인하고 MCP 툴 호출을 원격 작업으로 변환한다.
 *
 * MCP 는 stateless 모드로 처리한다. 요청마다 서버와 트랜스포트를 새로 만들어 요청 ID 충돌을 피한다.
 */

import * as http from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';
import { z } from 'zod';

import type { RemoteFileHint } from '../link/model';
import { countLines, hintsFromGrepOutput, hintsFromPaths } from '../link/service';
import * as adapter from './adapter';
import type { EditArgs, GlobArgs, GrepArgs, PathResolution, ReadArgs, RemoteContext, ServerEndpoint, ToolOutput, WriteArgs } from './model';
import { applyEdit, buildExecRequest, buildGlobArgs, buildGrepArgs, buildRipgrepRequest, DEFAULT_BASH_TIMEOUT_MS, DEFAULT_GREP_HEAD_LIMIT, DEFAULT_GREP_MODE, editResultText, GLOB_RESULT_LIMIT, isAuthorized, isBinary, LOOPBACK_HOST, MAX_BASH_TIMEOUT_MS, MAX_TOOL_OUTPUT_CHARS, MCP_PATH, outputLines, readCheckMessage, ReadTracker, renderExec, renderGlob, renderGrep, renderRead, resolveRemotePath, SERVER_NAME, serverBaseUrl, writeResultText } from './service';

const READ_TOOL = 'Read';
const BASH_TOOL = 'Bash';
const WRITE_TOOL = 'Write';
const EDIT_TOOL = 'Edit';
const GLOB_TOOL = 'Glob';
const GREP_TOOL = 'Grep';
const TEXT_ENCODING = 'utf8';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_UNAUTHORIZED = 401;
const HTTP_SERVER_ERROR = 500;
const ADDRESS_IN_USE = 'EADDRINUSE';
const JSON_CONTENT_TYPE = 'application/json';
const EMPTY_JSON = '{}';
/** 훅 요청 경로 접두어. 이 아래 경로는 MCP 대신 훅 처리기로 보낸다. */
const HOOK_PATH_PREFIX = '/hook/';
/** 훅 요청 본문 최대 크기. Write 툴 입력 전체가 담길 수 있다. */
const MAX_HOOK_BODY_BYTES = 32 * 1024 * 1024;

const PATH_NOTE = 'file_path may be a remote absolute POSIX path, a path relative to the remote project root, or a path under the local working directory (mapped onto the remote project root).';

const READ_DESCRIPTION = [
    'Reads a file from the remote project through Airlock and returns it with line numbers (cat -n format).',
    PATH_NOTE,
    'Use offset and limit for large files. Lines longer than 2000 characters are truncated.',
].join(' ');

const WRITE_DESCRIPTION = [
    'Writes a file on the remote project through Airlock, overwriting it if it exists. Parent directories are created as needed.',
    PATH_NOTE,
    'An existing file must be read first with mcp__airlock__Read, and the write fails if it changed since that read.',
    'Prefer mcp__airlock__Edit for changes to existing files; use this tool for new files or complete rewrites.',
].join(' ');

const EDIT_DESCRIPTION = [
    'Performs an exact string replacement in a file on the remote project through Airlock.',
    PATH_NOTE,
    'The file must be read first with mcp__airlock__Read. old_string must match the file exactly, including indentation (do not include the line number prefix from Read output).',
    'The edit fails if old_string is not found or matches more than once; add surrounding context or set replace_all to replace every occurrence.',
    'An empty old_string creates a new file with new_string when the file does not exist.',
].join(' ');

const GLOB_DESCRIPTION = [
    'Finds files on the remote project by glob pattern (for example "**/*.c" or "src/**/*.h") through Airlock using ripgrep.',
    `Returns matching absolute remote paths, most recently modified first, at most ${GLOB_RESULT_LIMIT}. Hidden files are included; .gitignore rules apply and .git is excluded.`,
].join(' ');

const GREP_DESCRIPTION = [
    'Searches file contents on the remote project with ripgrep through Airlock. Supports full regex syntax.',
    'Filter files with glob or type. output_mode "files_with_matches" (default) lists paths, "content" shows matching lines (supports -n, -A, -B, -C), "count" shows match counts.',
    `head_limit (default ${DEFAULT_GREP_HEAD_LIMIT}) and offset page through results. Hidden files are included; .gitignore rules apply and .git is excluded.`,
].join(' ');

function bashDescription(context: RemoteContext): string {
    return [
        `Runs a shell command on the remote host through Airlock. Each call starts in the remote project root (${context.remoteRoot}).`,
        'The working directory and environment do not persist between calls, so chain commands with `cd dir && ...` when needed.',
        'Use this tool for listing directories, searching (find, grep), building and any other shell work on the remote project.',
        `stdin is closed, so interactive commands are not supported. stdout and stderr are returned together and truncated to ${MAX_TOOL_OUTPUT_CHARS} characters.`,
    ].join(' ');
}

function output(result: ToolOutput): { content: { type: 'text'; text: string }[]; isError: boolean } {
    return { content: [{ type: 'text', text: result.text }], isError: result.isError };
}

function errorText(err: unknown): string {
    return err instanceof vscode.FileSystemError ? err.code : String(err);
}

function toolError(text: string): ToolOutput {
    return { text, isError: true };
}

/** Read 툴을 실행한다. 원격 파일 오류는 툴 오류로 변환한다. 읽은 파일은 수정 시각과 함께 기록한다. */
async function readTool(context: RemoteContext, tools: ToolState, args: ReadArgs): Promise<ToolOutput> {
    const resolved = resolveRemotePath(args.file_path, context);
    if (!resolved.ok) {
        return toolError(resolved.error);
    }
    try {
        const stat = await adapter.statRemote(context, resolved.path);
        if (stat.type & vscode.FileType.Directory) {
            return toolError(`${resolved.path} is a directory.`);
        }
        if (stat.size > adapter.MAX_READ_BYTES) {
            return toolError(`${resolved.path} is too large to read (${stat.size} bytes).`);
        }
        const bytes = await adapter.readRemote(context, resolved.path);
        const result = renderRead(bytes, args.offset, args.limit);
        if (!result.isError) {
            tools.tracker.record(resolved.path, stat.mtime);
            tools.onRemoteFiles([{ path: resolved.path, lines: countLines(Buffer.from(bytes).toString(TEXT_ENCODING)) }]);
        }
        return result;
    } catch (err) {
        return toolError(`Failed to read ${resolved.path}: ${errorText(err)}`);
    }
}

/** 프록시 툴이 공유하는 상태. 읽은 파일 기록과, 다룬 원격 파일을 알릴 곳. */
interface ToolState {
    tracker: ReadTracker;
    onRemoteFiles: RemoteFilesListener;
}

/** 프록시 툴이 다룬 원격 파일을 받는 함수. 채팅 링크용 대리 파일을 만드는 데 쓴다. */
export type RemoteFilesListener = (hints: RemoteFileHint[]) => void;

/** 프록시 서버가 다른 도메인에 넘기는 일. */
export interface ProxyHandlers {
    onRemoteFiles: RemoteFilesListener;
    /** CLI 훅 요청. 경로와 해석한 JSON 본문을 받는다. 응답은 이미 보낸 뒤다. */
    onHook: (path: string, payload: unknown) => void;
}

/** 원격 파일을 원격 경로로 기록한다. 기록한 파일의 새 수정 시각을 남겨 연속된 Edit 가 다시 읽지 않아도 되게 한다. */
async function writeAndRecord(context: RemoteContext, tools: ToolState, remotePath: string, text: string): Promise<void> {
    await adapter.writeRemote(context, remotePath, Buffer.from(text, TEXT_ENCODING));
    tools.tracker.record(remotePath, (await adapter.statRemote(context, remotePath)).mtime);
    tools.onRemoteFiles([{ path: remotePath, lines: countLines(text) }]);
}

/** Write 툴을 실행한다. 기존 파일은 Read 로 읽은 뒤 바뀌지 않았을 때만 덮어쓴다. */
async function writeTool(context: RemoteContext, tools: ToolState, args: WriteArgs): Promise<ToolOutput> {
    const resolved = resolveRemotePath(args.file_path, context);
    if (!resolved.ok) {
        return toolError(resolved.error);
    }
    try {
        const stat = await adapter.statRemoteIfExists(context, resolved.path);
        if (stat && stat.type & vscode.FileType.Directory) {
            return toolError(`${resolved.path} is a directory.`);
        }
        if (stat) {
            const check = tools.tracker.check(resolved.path, stat.mtime);
            if (check !== 'ok') {
                return toolError(readCheckMessage(check));
            }
        }
        await writeAndRecord(context, tools, resolved.path, args.content);
        return { text: writeResultText(resolved.path, stat === undefined), isError: false };
    } catch (err) {
        return toolError(`Failed to write ${resolved.path}: ${errorText(err)}`);
    }
}

/**
 * Edit 툴을 실행한다. 파일은 Read 로 읽은 뒤 바뀌지 않았어야 한다.
 * 내장 툴처럼 없는 파일에 빈 old_string 을 주면 new_string 으로 새 파일을 만든다.
 */
async function editTool(context: RemoteContext, tools: ToolState, args: EditArgs): Promise<ToolOutput> {
    const resolved = resolveRemotePath(args.file_path, context);
    if (!resolved.ok) {
        return toolError(resolved.error);
    }
    try {
        const stat = await adapter.statRemoteIfExists(context, resolved.path);
        if (!stat) {
            if (args.old_string !== '') {
                return toolError(`File does not exist: ${resolved.path}`);
            }
            await writeAndRecord(context, tools, resolved.path, args.new_string);
            return { text: writeResultText(resolved.path, true), isError: false };
        }
        if (stat.type & vscode.FileType.Directory) {
            return toolError(`${resolved.path} is a directory.`);
        }
        if (stat.size > adapter.MAX_READ_BYTES) {
            return toolError(`${resolved.path} is too large to edit (${stat.size} bytes).`);
        }
        const check = tools.tracker.check(resolved.path, stat.mtime);
        if (check !== 'ok') {
            return toolError(readCheckMessage(check));
        }
        const bytes = await adapter.readRemote(context, resolved.path);
        if (isBinary(bytes)) {
            return toolError(`${resolved.path} looks binary and cannot be edited as text.`);
        }
        // Buffer 디코딩은 BOM 을 문자로 유지하므로 다시 기록해도 BOM 이 보존된다.
        const edited = applyEdit(Buffer.from(bytes).toString(TEXT_ENCODING), args.old_string, args.new_string, args.replace_all ?? false);
        if (!edited.ok) {
            return toolError(edited.error);
        }
        await writeAndRecord(context, tools, resolved.path, edited.text);
        return { text: editResultText(resolved.path, edited.count), isError: false };
    } catch (err) {
        return toolError(`Failed to edit ${resolved.path}: ${errorText(err)}`);
    }
}

/** Glob, Grep 의 path 인자를 원격 경로로 바꾼다. 없으면 원격 프로젝트 루트. */
function searchPath(context: RemoteContext, path: string | undefined): PathResolution {
    return path === undefined || path.trim() === '' ? { ok: true, path: context.remoteRoot } : resolveRemotePath(path, context);
}

async function globTool(context: RemoteContext, tools: ToolState, args: GlobArgs): Promise<ToolOutput> {
    const base = searchPath(context, args.path);
    if (!base.ok) {
        return toolError(base.error);
    }
    const result = await adapter.ripgrepRemote(buildRipgrepRequest(buildGlobArgs(args.pattern, base.path), context.remoteRoot));
    const output = renderGlob(result);
    if (!output.isError) {
        tools.onRemoteFiles(hintsFromPaths(outputLines(result.stdout)));
    }
    return output;
}

async function grepTool(context: RemoteContext, tools: ToolState, args: GrepArgs): Promise<ToolOutput> {
    const target = searchPath(context, args.path);
    if (!target.ok) {
        return toolError(target.error);
    }
    const result = await adapter.ripgrepRemote(buildRipgrepRequest(buildGrepArgs(args, target.path), context.remoteRoot));
    const output = renderGrep(result, args);
    if (!output.isError) {
        tools.onRemoteFiles(hintsFromGrepOutput(outputLines(result.stdout), args.output_mode ?? DEFAULT_GREP_MODE));
    }
    return output;
}

function createMcpServer(context: RemoteContext, tools: ToolState, version: string): McpServer {
    const server = new McpServer({ name: SERVER_NAME, version });
    server.registerTool(READ_TOOL, {
        description: READ_DESCRIPTION,
        inputSchema: {
            file_path: z.string().describe('Remote file path to read.'),
            offset: z.number().int().min(1).optional().describe('Line number to start reading from (1-based).'),
            limit: z.number().int().min(1).optional().describe('Number of lines to read.'),
        },
        annotations: { readOnlyHint: true },
    }, async (args) => {
        const result = await readTool(context, tools, args);
        logger().info(`tool ${READ_TOOL} file_path=${args.file_path} error=${result.isError}`);
        return output(result);
    });
    server.registerTool(WRITE_TOOL, {
        description: WRITE_DESCRIPTION,
        inputSchema: {
            file_path: z.string().describe('Remote file path to write (absolute POSIX path recommended).'),
            content: z.string().describe('The content to write to the file.'),
        },
        annotations: { destructiveHint: true },
    }, async (args) => {
        const result = await writeTool(context, tools, args);
        logger().info(`tool ${WRITE_TOOL} file_path=${args.file_path} error=${result.isError}`);
        return output(result);
    });
    server.registerTool(EDIT_TOOL, {
        description: EDIT_DESCRIPTION,
        inputSchema: {
            file_path: z.string().describe('Remote file path to modify (absolute POSIX path recommended).'),
            old_string: z.string().describe('The exact text to replace.'),
            new_string: z.string().describe('The text to replace it with (must be different from old_string).'),
            replace_all: z.boolean().optional().describe('Replace all occurrences of old_string (default false).'),
        },
        annotations: { destructiveHint: true },
    }, async (args) => {
        const result = await editTool(context, tools, args);
        logger().info(`tool ${EDIT_TOOL} file_path=${args.file_path} replace_all=${args.replace_all ?? false} error=${result.isError}`);
        return output(result);
    });
    server.registerTool(GLOB_TOOL, {
        description: GLOB_DESCRIPTION,
        inputSchema: {
            pattern: z.string().describe('The glob pattern to match files against, for example "**/*.c".'),
            path: z.string().optional().describe('Remote directory to search in. Defaults to the remote project root.'),
        },
        annotations: { readOnlyHint: true },
    }, async (args) => {
        const started = Date.now();
        const result = await globTool(context, tools, args);
        logger().info(`tool ${GLOB_TOOL} pattern=${args.pattern} error=${result.isError} ms=${Date.now() - started}`);
        return output(result);
    });
    server.registerTool(GREP_TOOL, {
        description: GREP_DESCRIPTION,
        inputSchema: {
            pattern: z.string().describe('The regular expression pattern to search for in file contents (ripgrep syntax).'),
            path: z.string().optional().describe('Remote file or directory to search in. Defaults to the remote project root.'),
            glob: z.string().optional().describe('Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}").'),
            type: z.string().optional().describe('File type to search (rg --type), e.g. "c", "py", "js".'),
            output_mode: z.enum(['content', 'files_with_matches', 'count']).optional().describe('"content" shows matching lines, "files_with_matches" shows file paths (default), "count" shows match counts.'),
            '-i': z.boolean().optional().describe('Case insensitive search.'),
            '-n': z.boolean().optional().describe('Show line numbers in content mode. Defaults to true.'),
            '-A': z.number().int().min(0).optional().describe('Lines to show after each match (content mode).'),
            '-B': z.number().int().min(0).optional().describe('Lines to show before each match (content mode).'),
            '-C': z.number().int().min(0).optional().describe('Lines to show before and after each match (content mode).'),
            context: z.number().int().min(0).optional().describe('Alias for -C.'),
            head_limit: z.number().int().min(0).optional().describe(`Limit output to the first N lines or entries. Defaults to ${DEFAULT_GREP_HEAD_LIMIT}; 0 means unlimited.`),
            offset: z.number().int().min(0).optional().describe('Skip the first N lines or entries before applying head_limit.'),
            multiline: z.boolean().optional().describe('Enable multiline mode where . matches newlines.'),
        },
        annotations: { readOnlyHint: true },
    }, async (args) => {
        const started = Date.now();
        const result = await grepTool(context, tools, args);
        logger().info(`tool ${GREP_TOOL} mode=${args.output_mode ?? 'files_with_matches'} error=${result.isError} ms=${Date.now() - started}`);
        return output(result);
    });
    server.registerTool(BASH_TOOL, {
        description: bashDescription(context),
        inputSchema: {
            command: z.string().describe('Shell command to run on the remote host.'),
            timeout: z.number().int().min(1).max(MAX_BASH_TIMEOUT_MS).optional().describe(`Timeout in milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS}, max ${MAX_BASH_TIMEOUT_MS}).`),
            description: z.string().optional().describe('Short description of what the command does.'),
        },
    }, async (args) => {
        const started = Date.now();
        const result = renderExec(await adapter.execRemote(buildExecRequest(args, context)));
        logger().info(`tool ${BASH_TOOL} error=${result.isError} ms=${Date.now() - started}`);
        return output(result);
    });
    return server;
}

/** 실행 중인 프록시 서버. dispose 하면 포트를 닫는다. */
export interface ProxyServer extends vscode.Disposable {
    endpoint: ServerEndpoint;
}

function listen(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(port, LOOPBACK_HOST, () => {
            server.off('error', onError);
            const address = server.address();
            resolve(typeof address === 'object' && address ? address.port : port);
        });
    });
}

/**
 * 프록시 서버를 시작한다. 선호 포트가 사용 중이면 OS 가 배정한 포트로 바꾼다.
 * 실제 사용한 포트는 반환값의 endpoint 로 확인한다.
 */
export async function startProxyServer(context: RemoteContext, preferred: ServerEndpoint, version: string, handlers: ProxyHandlers): Promise<ProxyServer> {
    const log = logger();
    // 요청마다 MCP 서버를 새로 만들지만 읽은 파일 기록은 서버가 살아 있는 동안 유지한다.
    const tools: ToolState = { tracker: new ReadTracker(), onRemoteFiles: handlers.onRemoteFiles };
    const httpServer = http.createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
            log.error(`mcp request failed: ${err}`);
            if (!res.headersSent) {
                res.writeHead(HTTP_SERVER_ERROR).end();
            }
        });
    });

    async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const pathname = new URL(req.url ?? MCP_PATH, serverBaseUrl(preferred.port)).pathname;
        if (pathname.startsWith(HOOK_PATH_PREFIX)) {
            await handleHook(pathname, req, res);
            return;
        }
        if (pathname !== MCP_PATH) {
            res.writeHead(HTTP_NOT_FOUND).end();
            return;
        }
        if (!isAuthorized(req.headers.authorization, preferred.token)) {
            log.warn('mcp request rejected: invalid token');
            res.writeHead(HTTP_UNAUTHORIZED).end();
            return;
        }
        const server = createMcpServer(context, tools, version);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
            void transport.close();
            void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res);
    }

    /**
     * CLI 훅 요청을 처리한다. 훅 토큰을 확인하고 빈 JSON 으로 바로 응답한 뒤 처리기를 실행한다.
     * 응답에 결정을 담지 않으므로 CLI 의 권한 확인 흐름은 그대로 진행된다.
     */
    async function handleHook(pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (preferred.hookToken === undefined || !isAuthorized(req.headers.authorization, preferred.hookToken)) {
            log.warn('hook request rejected: invalid token');
            res.writeHead(HTTP_UNAUTHORIZED).end();
            return;
        }
        let payload: unknown;
        try {
            payload = JSON.parse((await readBody(req)).toString(TEXT_ENCODING));
        } catch (err) {
            log.warn(`hook request rejected: ${err}`);
            res.writeHead(HTTP_BAD_REQUEST).end();
            return;
        }
        res.writeHead(HTTP_OK, { 'Content-Type': JSON_CONTENT_TYPE }).end(EMPTY_JSON);
        handlers.onHook(pathname, payload);
    }

    let port: number;
    try {
        port = await listen(httpServer, preferred.port);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== ADDRESS_IN_USE) {
            throw err;
        }
        log.warn(`port ${preferred.port} is in use; using a new port`);
        port = await listen(httpServer, 0);
    }
    log.info(`mcp server listening on ${LOOPBACK_HOST}:${port}`);
    return {
        endpoint: { ...preferred, port },
        dispose: () => httpServer.close(),
    };
}

/** 요청 본문을 읽는다. 최대 크기를 넘으면 실패한다. */
function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_HOOK_BODY_BYTES) {
                reject(new Error(`body larger than ${MAX_HOOK_BODY_BYTES} bytes`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
