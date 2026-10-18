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

import * as adapter from './adapter';
import type { ReadArgs, RemoteContext, ServerEndpoint, ToolOutput } from './model';
import { buildExecRequest, DEFAULT_BASH_TIMEOUT_MS, isAuthorized, LOOPBACK_HOST, MAX_BASH_TIMEOUT_MS, MAX_TOOL_OUTPUT_CHARS, MCP_PATH, renderExec, renderRead, resolveRemotePath, SERVER_NAME } from './service';

const READ_TOOL = 'Read';
const BASH_TOOL = 'Bash';
const HTTP_NOT_FOUND = 404;
const HTTP_UNAUTHORIZED = 401;
const HTTP_SERVER_ERROR = 500;
const ADDRESS_IN_USE = 'EADDRINUSE';

const READ_DESCRIPTION = [
    'Reads a file from the remote project through Airlock and returns it with line numbers (cat -n format).',
    'file_path may be a remote absolute POSIX path, a path relative to the remote project root, or a path under the local working directory (mapped onto the remote project root).',
    'Use offset and limit for large files. Lines longer than 2000 characters are truncated.',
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

/** Read 툴을 실행한다. 원격 파일 오류는 툴 오류로 변환한다. */
async function readTool(context: RemoteContext, args: ReadArgs): Promise<ToolOutput> {
    const resolved = resolveRemotePath(args.file_path, context);
    if (!resolved.ok) {
        return { text: resolved.error, isError: true };
    }
    try {
        const stat = await adapter.statRemote(context, resolved.path);
        if (stat.type & vscode.FileType.Directory) {
            return { text: `${resolved.path} is a directory.`, isError: true };
        }
        if (stat.size > adapter.MAX_READ_BYTES) {
            return { text: `${resolved.path} is too large to read (${stat.size} bytes).`, isError: true };
        }
        return renderRead(await adapter.readRemote(context, resolved.path), args.offset, args.limit);
    } catch (err) {
        const code = err instanceof vscode.FileSystemError ? err.code : String(err);
        return { text: `Failed to read ${resolved.path}: ${code}`, isError: true };
    }
}

function createMcpServer(context: RemoteContext, version: string): McpServer {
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
        const result = await readTool(context, args);
        logger().info(`tool ${READ_TOOL} file_path=${args.file_path} error=${result.isError}`);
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
export async function startProxyServer(context: RemoteContext, preferred: ServerEndpoint, version: string): Promise<ProxyServer> {
    const log = logger();
    const httpServer = http.createServer((req, res) => {
        void handleRequest(req, res).catch((err) => {
            log.error(`mcp request failed: ${err}`);
            if (!res.headersSent) {
                res.writeHead(HTTP_SERVER_ERROR).end();
            }
        });
    });

    async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (new URL(req.url ?? MCP_PATH, `http://${LOOPBACK_HOST}`).pathname !== MCP_PATH) {
            res.writeHead(HTTP_NOT_FOUND).end();
            return;
        }
        if (!isAuthorized(req.headers.authorization, preferred.token)) {
            log.warn('mcp request rejected: invalid token');
            res.writeHead(HTTP_UNAUTHORIZED).end();
            return;
        }
        const server = createMcpServer(context, version);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
            void transport.close();
            void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res);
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
        endpoint: { port, token: preferred.token },
        dispose: () => httpServer.close(),
    };
}
