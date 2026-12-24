/**
 * Runs the official Codex CLI briefly as app-server and sends requests over JSON-RPC. Shared by the local and remote extensions.
 *
 * app-server exchanges one JSON per line (stdio). It answers requests sent by the server with "not supported" and ignores notifications.
 * At startup, app-server may refresh the token and request the model list using the login information in the Codex home (same as the one the official extension starts).
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

import { logger } from '../core/logger';

/** Timeout of one app-server request. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Time to wait for app-server to end by itself when closing it. */
const EXIT_WAIT_MS = 5000;
/** Maximum length of app-server error output kept in the log. */
const STDERR_LOG_LIMIT = 4000;
const APP_SERVER_ARGS = ['app-server'];
const JSONRPC_VERSION = '2.0';
const METHOD_NOT_FOUND = -32601;
const UTF8 = 'utf8';
const KILL_SIGNAL = 'SIGKILL';
/** Client name reported to app-server. */
const CLIENT_NAME = 'airgap_agent';
const CLIENT_TITLE = 'AI Agent for Airgap Env';

/** Whether the CLI can be run. On Windows only its existence is checked. */
export async function isRunnable(file: string): Promise<boolean> {
    try {
        await access(file, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** app-server error response. */
export class RpcError extends Error {
    constructor(readonly code: number, message: string) {
        super(message);
    }
}

interface PendingRequest {
    resolve(result: unknown): void;
    reject(err: Error): void;
    timer: NodeJS.Timeout;
}

/** Runs `codex app-server` and exchanges requests. */
export class AppServerClient {
    private readonly pending = new Map<number, PendingRequest>();
    private nextId = 0;
    private stderr = '';
    private exited: Promise<void>;
    private exitError: Error | undefined;

    private constructor(private readonly child: ChildProcessWithoutNullStreams) {
        this.exited = new Promise((resolve) => {
            child.once('close', () => resolve());
            child.once('error', () => resolve());
        });
        child.once('error', (err) => this.fail(err));
        child.once('close', (code, signal) => this.fail(new Error(`app-server exited (code=${code} signal=${signal})`)));
        // Writing after the server has already ended raises EPIPE. The request fails through the exit handling above, so it is swallowed here.
        child.stdin.on('error', () => undefined);
        child.stderr.setEncoding(UTF8);
        child.stderr.on('data', (text: string) => {
            this.stderr = `${this.stderr}${text}`.slice(-STDERR_LOG_LIMIT);
        });
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('line', (line) => this.onLine(line));
    }

    /** Runs the CLI as app-server. `env` is added to the process environment. */
    static start(cliPath: string, env: Record<string, string>, cwd: string): AppServerClient {
        const child = spawn(cliPath, APP_SERVER_ARGS, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
        return new AppServerClient(child);
    }

    /** Runs the CLI as app-server and completes `initialize`. On failure it closes and throws. `clientVersion` is the extension version reported to app-server. */
    static async connect(cliPath: string, env: Record<string, string>, cwd: string, clientVersion: string): Promise<AppServerClient> {
        const client = AppServerClient.start(cliPath, env, cwd);
        try {
            await client.request('initialize', { clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: clientVersion }, capabilities: { experimentalApi: true } });
            client.notify('initialized');
            return client;
        } catch (err) {
            await client.close();
            throw err;
        }
    }

    /** Sends a request and waits for the result. Throws `RpcError` on an error response. */
    request(method: string, params: unknown): Promise<unknown> {
        if (this.exitError) {
            return Promise.reject(this.exitError);
        }
        this.nextId += 1;
        const id = this.nextId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} timed out`));
            }, REQUEST_TIMEOUT_MS);
            this.pending.set(id, { resolve, reject, timer });
            this.send({ jsonrpc: JSONRPC_VERSION, id, method, params });
        });
    }

    /** Sends a notification. */
    notify(method: string): void {
        this.send({ jsonrpc: JSONRPC_VERSION, method });
    }

    /** Closes the input to end it, and forces it to end if it does not. If there is error output, it is written to the log. */
    async close(): Promise<void> {
        this.child.stdin.end();
        const timer = setTimeout(() => this.child.kill(KILL_SIGNAL), EXIT_WAIT_MS);
        await this.exited;
        clearTimeout(timer);
        // The CLI log contains terminal color codes, so they are stripped.
        const output = stripVTControlCharacters(this.stderr).trim();
        if (output) {
            logger().info(`codex app-server stderr: ${output}`);
        }
    }

    private send(message: unknown): void {
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    private onLine(line: string): void {
        let message: { id?: unknown; method?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
        try {
            message = JSON.parse(line);
        } catch {
            return;
        }
        if (typeof message.method === 'string') {
            if (message.id !== undefined) {
                // The server sent a request (an approval request, etc.). This client does not start conversations, so it answers that it is not supported.
                this.send({ jsonrpc: JSONRPC_VERSION, id: message.id, error: { code: METHOD_NOT_FOUND, message: 'not supported' } });
            }
            return;
        }
        const pending = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
        if (!pending) {
            return;
        }
        this.pending.delete(message.id as number);
        clearTimeout(pending.timer);
        if (message.error) {
            pending.reject(new RpcError(typeof message.error.code === 'number' ? message.error.code : 0, String(message.error.message)));
        } else {
            pending.resolve(message.result);
        }
    }

    private fail(err: Error): void {
        this.exitError ??= err;
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.reject(err);
            this.pending.delete(id);
        }
    }
}
