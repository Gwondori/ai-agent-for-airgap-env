/**
 * 공식 Codex CLI 를 app-server 로 잠깐 실행해 JSON-RPC 로 요청한다. 로컬·원격 확장이 함께 쓴다.
 *
 * app-server 는 줄마다 JSON 하나를 주고받는다(stdio). 서버가 보내는 요청에는 지원하지 않는다고 답하고, 알림은 무시한다.
 * app-server 는 시작할 때 Codex 홈의 로그인 정보로 토큰 갱신과 모델 목록 요청을 할 수 있다(공식 확장이 띄우는 것과 같다).
 */

import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

import { logger } from '../core/logger';

/** app-server 요청 하나의 제한 시간. */
const REQUEST_TIMEOUT_MS = 30_000;
/** app-server 를 닫을 때 스스로 끝나기를 기다리는 시간. */
const EXIT_WAIT_MS = 5000;
/** 로그에 남길 app-server 오류 출력의 최대 길이. */
const STDERR_LOG_LIMIT = 4000;
const APP_SERVER_ARGS = ['app-server'];
const JSONRPC_VERSION = '2.0';
const METHOD_NOT_FOUND = -32601;
const UTF8 = 'utf8';
const KILL_SIGNAL = 'SIGKILL';
/** app-server 에 알리는 클라이언트 이름. */
const CLIENT_NAME = 'airgap_agent';
const CLIENT_TITLE = 'AI Agent for Airgap Env';

/** CLI 를 실행할 수 있는지. Windows 는 있는지만 본다. */
export async function isRunnable(file: string): Promise<boolean> {
    try {
        await access(file, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** app-server 오류 응답. */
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

/** codex app-server 를 실행하고 요청을 주고받는다. */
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
        // 서버가 먼저 끝난 뒤 쓰면 EPIPE 가 난다. 요청은 위의 종료 처리로 실패하므로 여기서는 삼킨다.
        child.stdin.on('error', () => undefined);
        child.stderr.setEncoding(UTF8);
        child.stderr.on('data', (text: string) => {
            this.stderr = `${this.stderr}${text}`.slice(-STDERR_LOG_LIMIT);
        });
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('line', (line) => this.onLine(line));
    }

    /** CLI 를 app-server 로 실행한다. env 는 프로세스 환경에 더할 값이다. */
    static start(cliPath: string, env: Record<string, string>, cwd: string): AppServerClient {
        const child = spawn(cliPath, APP_SERVER_ARGS, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
        return new AppServerClient(child);
    }

    /** CLI 를 app-server 로 실행하고 initialize 를 마친다. 실패하면 닫고 예외를 던진다. clientVersion 은 app-server 에 알릴 확장 버전이다. */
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

    /** 요청을 보내고 결과를 기다린다. 오류 응답이면 RpcError 를 던진다. */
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

    /** 알림을 보낸다. */
    notify(method: string): void {
        this.send({ jsonrpc: JSONRPC_VERSION, method });
    }

    /** 입력을 닫아 끝내고, 끝나지 않으면 강제로 끝낸다. 오류 출력이 있으면 로그에 남긴다. */
    async close(): Promise<void> {
        this.child.stdin.end();
        const timer = setTimeout(() => this.child.kill(KILL_SIGNAL), EXIT_WAIT_MS);
        await this.exited;
        clearTimeout(timer);
        // CLI 로그에는 터미널 색 코드가 들어 있어 걷어 낸다.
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
                // 서버가 보낸 요청(승인 요청 등). 이 클라이언트는 대화를 시작하지 않으므로 지원하지 않는다고 답한다.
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
