/**
 * 원격 Codex 명령 경계. 상태 확인, 번들 설치, exec-server 시작을 처리하고 확장 호스트가 끝나면 exec-server 를 종료한다.
 *
 * exec-server 는 확장 호스트(창)마다 하나만 띄우고, 같은 확장 버전 요청에는 같은 접속 정보를 돌려준다.
 * 로컬에서는 vscode.env.asExternalUri 가 만든 포트 전달 주소로 접속한다. 원격 확장 호스트에서 호출해야 원격 포트가 전달된다.
 */

import { randomBytes } from 'node:crypto';

import type { CodexEndpoint, CodexInstallResult, CodexRequest, CodexStatus, CodexTarget } from 'airlock-common/codex';
import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { cleanStaleExecServers, fileExists, installArchive, isExecutable, removePidFileSync, startExecServer, stopProcessGroup, writePidFile } from './adapter';
import type { RunningExecServer } from './adapter';
import type { CodexPaths } from './service';
import { codexPaths, codexTargetFor, execServerArgs, forwardTarget, pidFileName, runDir, tokenSha256, toWebSocketUrl, validateCodexRequest } from './service';

/** exec-server 가 포트를 알릴 때까지 기다리는 최대 시간. */
const START_TIMEOUT_MS = 20_000;
/** 접속 토큰 길이(바이트). */
const TOKEN_BYTES = 32;
const TOKEN_ENCODING = 'hex';

/** 이 확장 호스트가 띄운 exec-server. */
interface ExecServerState {
    running: RunningExecServer;
    extensionVersion: string;
    endpoint: CodexEndpoint;
}

/** 요청 검증과 플랫폼·경로 계산 결과. */
type Resolved = { request: CodexRequest; target: CodexTarget; paths: CodexPaths } | { error: string };

export class CodexRemote implements vscode.Disposable {
    private server: ExecServerState | undefined;
    /** 시작 요청을 차례로 처리하기 위한 직전 요청. 동시에 와도 exec-server 는 하나만 띄운다. */
    private queue: Promise<unknown> = Promise.resolve();
    private readonly pidFile = pidFileName(process.pid);

    constructor(private readonly home: string) {}

    private resolve(raw: unknown): Resolved {
        const request = validateCodexRequest(raw);
        if (typeof request === 'string') {
            return { error: request };
        }
        const target = codexTargetFor(process.platform, process.arch);
        if (!target) {
            return { error: `unsupported remote platform ${process.platform}-${process.arch}` };
        }
        return { request, target, paths: codexPaths(this.home, request.extensionVersion, target) };
    }

    private isRunning(extensionVersion: string): boolean {
        return this.server !== undefined && this.server.extensionVersion === extensionVersion && this.server.running.child.exitCode === null;
    }

    /** 원격 플랫폼, 설치 여부, 업로드 위치, 실행 여부를 알려준다. */
    async status(raw: unknown): Promise<CodexStatus> {
        const base = { platform: process.platform, arch: process.arch, installed: false, running: false };
        const resolved = this.resolve(raw);
        if ('error' in resolved) {
            return { ...base, target: codexTargetFor(process.platform, process.arch), error: resolved.error };
        }
        const { request, target, paths } = resolved;
        return { ...base, target, installDir: paths.installDir, uploadPath: paths.uploadPath, installed: isExecutable(paths.executable), running: this.isRunning(request.extensionVersion) };
    }

    /** airlock 이 업로드 경로에 올린 압축 파일을 설치한다. */
    async install(raw: unknown): Promise<CodexInstallResult> {
        const log = logger();
        const resolved = this.resolve(raw);
        if ('error' in resolved) {
            return { ok: false, error: resolved.error };
        }
        const { target, paths } = resolved;
        if (!(await fileExists(paths.uploadPath))) {
            return { ok: false, error: `no uploaded archive at ${paths.uploadPath}` };
        }
        const started = Date.now();
        try {
            await installArchive(paths, target.binDir);
        } catch (err) {
            log.error(`codex install failed: ${err}`);
            return { ok: false, error: String(err) };
        }
        log.info(`codex installed at ${paths.installDir} ms=${Date.now() - started}`);
        return { ok: true };
    }

    /** exec-server 를 시작하고 로컬 접속 정보를 돌려준다. 요청은 차례로 처리한다. */
    start(raw: unknown): Promise<CodexEndpoint> {
        const next = this.queue.then(() => this.startNow(raw));
        this.queue = next.catch(() => undefined);
        return next;
    }

    private async startNow(raw: unknown): Promise<CodexEndpoint> {
        const log = logger();
        const resolved = this.resolve(raw);
        if ('error' in resolved) {
            return { ok: false, error: resolved.error };
        }
        const { request, paths } = resolved;
        if (this.server && this.isRunning(request.extensionVersion)) {
            return this.server.endpoint;
        }
        if (!isExecutable(paths.executable)) {
            return { ok: false, error: `codex ${request.extensionVersion} is not installed at ${paths.installDir}` };
        }
        this.stop();
        const stale = await cleanStaleExecServers(runDir(this.home));
        if (stale > 0) {
            log.info(`stopped ${stale} exec-server(s) left by closed windows`);
        }
        const token = randomBytes(TOKEN_BYTES).toString(TOKEN_ENCODING);
        let running: RunningExecServer;
        try {
            running = await startExecServer(paths.executable, execServerArgs(tokenSha256(token)), this.home, START_TIMEOUT_MS, (line) => log.debug(`exec-server: ${line}`));
        } catch (err) {
            log.error(`${err}`);
            return { ok: false, error: String(err) };
        }
        const external = await vscode.env.asExternalUri(vscode.Uri.parse(forwardTarget(running.port)));
        const execServerUrl = toWebSocketUrl(external.toString(true));
        if (!execServerUrl) {
            stopProcessGroup(running.child.pid);
            return { ok: false, error: `unexpected forwarded address ${external.toString(true)}` };
        }
        const endpoint: CodexEndpoint = { ok: true, execServerUrl, authBearerToken: token };
        this.server = { running, extensionVersion: request.extensionVersion, endpoint };
        await writePidFile(runDir(this.home), this.pidFile, running.child.pid ?? 0);
        running.child.on('exit', (code, signal) => {
            log.warn(`exec-server pid=${running.child.pid} exited code=${code} signal=${signal}`);
            if (this.server?.running === running) {
                this.server = undefined;
                removePidFileSync(runDir(this.home), this.pidFile);
            }
        });
        log.info(`exec-server pid=${running.child.pid} codex=${request.extensionVersion} port=${running.port} forwarded=${execServerUrl}`);
        return endpoint;
    }

    /** 실행 중인 exec-server 를 종료한다. */
    private stop(): void {
        if (!this.server) {
            return;
        }
        logger().info(`stopping exec-server pid=${this.server.running.child.pid}`);
        stopProcessGroup(this.server.running.child.pid);
        this.server = undefined;
        removePidFileSync(runDir(this.home), this.pidFile);
    }

    dispose(): void {
        this.stop();
    }
}
