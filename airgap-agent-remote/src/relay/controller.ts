/**
 * 원격 인터넷 중계.
 *
 * 프록시: 원격 서버가 http_proxy·https_proxy 로 받은 `http://127.0.0.1:<포트>` 에서 요청을 받는다. 같은 원격 서버의 창(확장 호스트)마다
 * 이 확장이 하나씩 돌지만 포트는 하나이므로 먼저 연 창이 받고(serving), 나머지는 기다렸다가 그 창이 닫히면 이어받는다(standby).
 * 허용 목록의 도메인은 터널로 PC 에 넘기고, 나머지는 원격에서 직접 연결한다. 로컬 확장이 붙지 않으면(지웠거나 아직 켜지는 중)
 * 잠시 기다린 뒤 직접 연결해, 남은 설정 때문에 원격의 다른 프로그램이 막히지 않게 한다.
 * Linux 에서는 연결한 쪽의 uid 를 확인해 같은 원격의 다른 사용자가 이 프록시를 쓰지 못하게 한다.
 *
 * 터널: 127.0.0.1 의 임의 포트를 asExternalUri 로 PC 에 연다. 로컬 확장이 그리로 연결을 미리 열어 두고(토큰 확인),
 * 프록시가 터널로 넘길 요청을 받으면 그중 하나를 그 요청에만 쓴다. PC 가 허용 목록을 다시 확인하고 목적지에 연결한다.
 * 터널은 PC 쪽 닫힘을 이쪽에 전하지 않으므로 PC 가 제때 답하지 않는 연결은 버리고 다른 연결을 쓰며, 데이터는 틀로 주고받고
 * 터널 연결은 이쪽이 닫는다(airgap-agent-common/relay 의 RelayFrame).
 *
 * 직접 연결 확인: 로컬 확장이 상태를 물을 때 허용 목록의 목적지 몇 곳에 원격에서 직접 연결해 본다. 모두 닿지 않으면 폐쇄망으로 보고,
 * 로컬 확장은 중계 켜기를 꼭 할 일로 보여 준다.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type * as net from 'node:net';
import { createServer } from 'node:net';

import { logger } from 'airgap-agent-common/logger';
import { RELAY_EVENTS_WAIT_MS, RELAY_PROBE_MAX_TARGETS, RELAY_WIRE_VERSION } from 'airgap-agent-common/relay';
import type { RelayEvent, RelayEvents, RelayInternet, RelayPrepareResult, RelayProxyState, RelayRemoteStatus, RelayRestartResult, RelayStartResult, RelayTarget } from 'airgap-agent-common/relay';
import { encodeRelayMessage, isRelayAllowed, parseRelayAccepted, parseRelayHello, parseRelayOpened, parseRelayRules } from 'airgap-agent-common/relay-service';
import type { RelayRule } from 'airgap-agent-common/relay-service';
import type * as vscode from 'vscode';

import * as adapter from './adapter';
import { CONNECT_ESTABLISHED, localProxyPort, MIN_STOP_TARGET, parseProbeTargets, parseProxyHead, planServerStop, plainResponse, portCandidates, proxyFromEnv, STATUS_AGENT } from './service';

/** 로컬 확장이 붙기를 기다리는 시간. 지나면 붙을 때까지 직접 연결한다. */
const ATTACH_WAIT_MS = 15_000;
/** 터널 연결이 생기기를 기다리는 시간. */
const LINK_WAIT_MS = 15_000;
/** open 을 보낸 뒤 PC 가 accepted 로 답하기를 기다리는 시간. 넘으면 그 터널 연결은 끊긴 것으로 보고 다른 연결을 쓴다. */
const ACCEPT_WAIT_MS = 3_000;
/** 요청 하나에 써 볼 터널 연결 수. */
const MAX_LINK_ATTEMPTS = 4;
/** PC 가 목적지에 연결했다고 답하기를 기다리는 시간. PC 쪽 연결 제한 시간보다 길다. */
const OPEN_WAIT_MS = 20_000;
const DIRECT_CONNECT_MS = 10_000;
const HEAD_WAIT_MS = 30_000;
const MAX_HEAD_BYTES = 64 * 1024;
const HELLO_WAIT_MS = 10_000;
/** 같은 사용자의 다른 창이 포트를 쓸 때와 다른 프로그램이 쓸 때 다시 열어 보는 간격. */
const STANDBY_RETRY_MS = 3_000;
const CONFLICT_RETRY_MS = 30_000;
const STATUS_PROBE_MS = 2_000;
/** 직접 연결 확인에서 목적지마다 기다리는 시간과, 같은 확인 결과를 다시 쓰는 시간. */
const INTERNET_PROBE_MS = 3_000;
const INTERNET_REUSE_MS = 60_000;
/** 쌓아 둘 대기 터널 연결 수의 상한. 넘게 오면 닫는다. */
const MAX_IDLE_LINKS = 32;
/** 고정 포트 후보 수. */
const PORT_CANDIDATES = 50;
/** 남겨 둘 일의 수와, 같은 일을 다시 알리지 않는 시간. */
const MAX_EVENTS = 100;
/** 경로(터널·직접)를 info 로그로 남긴 목적지 수의 상한. 넘으면 처음부터 다시 센다. */
const MAX_LOGGED_ROUTES = 1000;
const EVENT_REPEAT_MS = 60_000;
const TOKEN_BYTES = 32;
const TOKEN_ENCODING = 'hex';
const LINUX_PLATFORM = 'linux';
/** 서버를 끄기 전에 기다리는 시간. 명령 응답이 로컬에 먼저 닿게 한다. */
const SERVER_STOP_DELAY_MS = 500;
const SERVER_STOP_SIGNAL = 'SIGTERM';
const RESTART_MESSAGE = 'The remote VS Code Server was not started with the relay settings. Restart the remote server and try again.';

interface EventEntry {
    seq: number;
    event: RelayEvent;
}

/** 원격에서 생긴 일을 번호와 함께 모아 두고, 기다리는 요청에 넘긴다. */
class EventLog {
    private seq = 0;
    private entries: EventEntry[] = [];
    private readonly waiters = new Set<() => void>();
    private readonly recent = new Map<string, number>();

    /** 일을 더한다. key 가 같은 일은 EVENT_REPEAT_MS 안에 다시 더하지 않는다. */
    push(event: RelayEvent, key?: string): void {
        const now = Date.now();
        if (key) {
            const last = this.recent.get(key);
            if (last !== undefined && now - last < EVENT_REPEAT_MS) {
                return;
            }
            this.recent.set(key, now);
        }
        this.seq += 1;
        this.entries.push({ seq: this.seq, event });
        if (this.entries.length > MAX_EVENTS) {
            this.entries = this.entries.slice(-MAX_EVENTS);
        }
        for (const wake of this.waiters) {
            wake();
        }
    }

    /** after 뒤의 일을 돌려준다. 없으면 생길 때까지 최대 waitMs 기다린다. 원격 확장이 다시 시작해 번호가 앞서면 처음부터 준다. */
    async wait(after: number, waitMs: number): Promise<RelayEvents> {
        const from = after > this.seq ? 0 : after;
        if (!this.entries.some((entry) => entry.seq > from)) {
            await new Promise<void>((resolve) => {
                const wake = (): void => {
                    clearTimeout(timer);
                    this.waiters.delete(wake);
                    resolve();
                };
                const timer = setTimeout(wake, waitMs);
                this.waiters.add(wake);
            });
        }
        return { next: this.seq, events: this.entries.filter((entry) => entry.seq > from).map((entry) => entry.event) };
    }

    dispose(): void {
        for (const wake of this.waiters) {
            wake();
        }
    }
}

export class RelayServer implements vscode.Disposable {
    private readonly log = logger();
    private readonly uid = process.getuid?.();
    private readonly eventLog = new EventLog();
    private rules: RelayRule[] = [];
    /** 로컬 확장이 relayStart 로 붙었다. */
    private attached = false;
    /** 로컬 확장을 기다렸지만 오지 않았다. 붙을 때까지 기다리지 않고 직접 연결한다. */
    private localAbsent = false;
    private readonly attachWaiters = new Set<() => void>();
    private proxy: net.Server | undefined;
    private proxyPort: number | undefined;
    private state: RelayProxyState = 'stopped';
    private retryTimer: NodeJS.Timeout | undefined;
    private endpoint: { server: net.Server; uri: string; token: Buffer } | undefined;
    private idle: net.Socket[] = [];
    /** 대기 중인 터널 연결에 걸어 둔 처리기. 쓰기 전에 뗀다. */
    private readonly idleGuards = new Map<net.Socket, { onData: () => void; onClose: () => void }>();
    private readonly linkWaiters: ((link: net.Socket) => void)[] = [];
    private uidWarned = false;
    private disposed = false;
    /** 경로를 info 로그로 남긴 목적지. 어떤 도메인이 쓰이는지 알 수 있게 목적지마다 처음 한 번만 info 로, 그 뒤는 debug 로 남긴다. */
    private readonly loggedRoutes = new Set<string>();
    /** 마지막 직접 연결 확인. 목적지가 같고 INTERNET_REUSE_MS 안이면 다시 확인하지 않는다. */
    private internetProbe: { key: string; at: number; result: Promise<RelayInternet> } | undefined;

    constructor(private readonly storageDir: string) {}

    /**
     * 원격 서버가 기록한 포트로 시작했으면 로컬 확장을 기다리지 않고 프록시를 연다. 창이 열리자마자 오는 요청도 받기 위해서다.
     * 중계를 껐지만 원격 서버가 아직 그 포트를 쓰면(다시 시작하지 않고 창만 다시 로드함) 프록시를 열어 모두 직접 연결한다.
     * 열지 않으면 원격 프로그램이 닫힌 포트로 연결하다 실패한다.
     */
    async init(): Promise<void> {
        const envPort = this.envPort();
        const record = await adapter.readRecord(this.storageDir);
        if (record.off !== undefined && envPort !== record.off) {
            await adapter.writeRecord(this.storageDir, { port: record.port, off: undefined });
        }
        if (envPort === undefined) {
            return;
        }
        if (envPort === record.port) {
            this.log.info(`relay: the remote server uses the relay on port ${envPort}`);
            await this.openProxy(envPort);
        } else if (envPort === record.off) {
            // 로컬 확장을 기다리지 않고 직접 연결한다. 로컬 확장이 다시 켜서 붙으면 그때부터 넘긴다.
            this.localAbsent = true;
            this.log.info(`relay: the relay is off, but the remote server still uses port ${envPort}; connecting directly until the remote server restarts`);
            await this.openProxy(envPort);
        }
    }

    /**
     * 고정 포트를 정해 기록한다. renew 가 아니면 켠 포트, 껐지만 서버가 아직 쓰는 포트 순으로 그대로 쓴다.
     * 꺼 둔 포트를 다시 쓰면 원격 서버를 다시 시작하지 않고 다시 켤 수 있다.
     */
    async prepare(request: unknown): Promise<RelayPrepareResult> {
        const renew = typeof request === 'object' && request !== null && (request as { renew?: unknown }).renew === true;
        const record = await adapter.readRecord(this.storageDir);
        if (!renew && record.port !== undefined) {
            return { port: record.port };
        }
        if (!renew && record.off !== undefined && ((this.proxy !== undefined && this.proxyPort === record.off) || (await adapter.isPortFree(record.off)))) {
            await adapter.writeRecord(this.storageDir, { port: record.off, off: undefined });
            this.log.info(`relay: chose port ${record.off} again`);
            return { port: record.off };
        }
        const used = [record.port, record.off];
        const candidates = portCandidates(await adapter.ephemeralPortRange(), this.uid ?? 0, PORT_CANDIDATES).filter((port) => !used.includes(port));
        for (const port of candidates) {
            if (await adapter.isPortFree(port)) {
                await adapter.writeRecord(this.storageDir, { port, off: undefined });
                this.log.info(`relay: chose port ${port}`);
                return { port };
            }
        }
        throw new Error('No free port was found on the remote host for the relay.');
    }

    /** 중계 상태. 요청에 확인할 목적지가 있으면 원격에서 직접 연결해 본 결과도 담는다(최대 INTERNET_PROBE_MS). */
    async status(request: unknown): Promise<RelayRemoteStatus> {
        const envProxy = proxyFromEnv(process.env);
        const envPort = localProxyPort(envProxy);
        const record = await adapter.readRecord(this.storageDir);
        const ownProxy = envPort !== undefined && (envPort === record.port || envPort === record.off || envPort === this.proxyPort);
        const internet = envProxy !== undefined && !ownProxy ? 'proxy' : await this.checkInternet(parseProbeTargets(request, RELAY_PROBE_MAX_TARGETS));
        return { envProxy, envPort, recordedPort: record.port, proxy: this.state, idleConnections: this.idle.length, internet };
    }

    /** 로컬 확장이 붙는다. 허용 목록을 받고 프록시와 터널 입구를 연다. 이미 붙었으면 허용 목록만 바꾼다. */
    async start(request: unknown): Promise<RelayStartResult> {
        const { port, allowedDomains } = (typeof request === 'object' && request !== null ? request : {}) as { port?: unknown; allowedDomains?: unknown };
        if (typeof port !== 'number' || !Array.isArray(allowedDomains)) {
            throw new Error('invalid relay start request');
        }
        if (this.envPort() !== port) {
            throw new Error(RESTART_MESSAGE);
        }
        const { rules, invalid } = parseRelayRules(allowedDomains);
        if (invalid.length > 0) {
            this.log.warn(`relay: ignored invalid allowed domains: ${invalid.join(', ')}`);
        }
        this.rules = rules;
        if (!this.attached) {
            this.log.info(`relay: the local extension attached with ${rules.length} allowed domain rule(s)`);
        }
        this.attached = true;
        this.localAbsent = false;
        for (const wake of this.attachWaiters) {
            wake();
        }
        await this.openProxy(port);
        const endpoint = await this.openEndpoint();
        return { endpoint: endpoint.uri, token: endpoint.token.toString(TOKEN_ENCODING), proxy: this.state };
    }

    events(request: unknown): Promise<RelayEvents> {
        const after = typeof request === 'object' && request !== null ? (request as { after?: unknown }).after : undefined;
        return this.eventLog.wait(typeof after === 'number' ? after : 0, RELAY_EVENTS_WAIT_MS);
    }

    /**
     * 중계를 끈다. 터널을 닫고 기록을 지운다. 원격 서버는 다시 시작하기 전까지 이 포트를 프록시로 알고 있으므로
     * 프록시는 열어 두고 모든 요청을 직접 연결한다. 다시 시작한 서버는 기록이 없어 프록시를 열지 않는다.
     */
    async stop(): Promise<void> {
        this.rules = [];
        this.attached = true;
        this.localAbsent = false;
        for (const wake of this.attachWaiters) {
            wake();
        }
        await this.closeEndpoint();
        const record = await adapter.readRecord(this.storageDir);
        const envPort = this.envPort();
        // 원격 서버가 켠 포트로 시작했으면 그 포트를 off 로 남긴다. 이 서버의 다른 창이나 다시 로드한 창도 프록시를 열어 직접 연결한다.
        await adapter.writeRecord(this.storageDir, { port: undefined, off: envPort !== undefined && envPort === record.port ? envPort : undefined });
        this.log.info('relay: turned off; the proxy connects directly until the remote server restarts');
    }

    /**
     * 이 확장 호스트를 띄운 VS Code Server 를 새 환경으로 다시 시작할 수 있게 끈다(planServerStop). 응답한 뒤 잠시 있다가 끈다.
     * 부모 프로세스가 server-main.js 가 아니면 아무것도 끄지 않고 예외를 던진다. 같은 서버를 쓰는 다른 창도 연결이 끊겼다가 다시 연결된다.
     */
    async restartServer(): Promise<RelayRestartResult> {
        const pid = process.ppid;
        const table = await adapter.listProcesses();
        const plan = planServerStop(pid, table);
        if (!plan) {
            const parent = table.find((entry) => entry.pid === pid)?.args.slice(0, 2).join(' ');
            throw new Error(`The VS Code Server process was not found (parent ${pid}: ${parent || 'unknown'}).`);
        }
        // 이 확장 호스트가 든 그룹은 마지막에 끈다. 먼저 끄면 나머지를 끄지 못한다.
        const ownGroup = table.find((entry) => entry.pid === process.pid)?.groupId;
        // 계획에서 이미 뺐지만, 0·1 은 신호 하나로 많은 프로세스를 끌 수 있으므로 끄기 직전에도 다시 뺀다.
        const safe = (target: number): boolean => target >= MIN_STOP_TARGET;
        const groups = [...plan.groups.filter((group) => safe(group) && group !== ownGroup), ...plan.groups.filter((group) => safe(group) && group === ownGroup)];
        const pids = plan.pids.filter((target) => safe(target) && target !== process.pid);
        this.log.info(`relay: stopping the VS Code Server (pid ${pid}, processes ${pids.join(', ')}, groups ${groups.join(', ') || 'none'}) so that it starts again with the relay settings`);
        setTimeout(() => {
            for (const target of [...pids, ...groups.map((group) => -group)]) {
                try {
                    process.kill(target, SERVER_STOP_SIGNAL);
                } catch (err) {
                    this.log.warn(`relay: could not stop ${target < 0 ? `process group ${-target}` : `process ${target}`}: ${err}`);
                }
            }
        }, SERVER_STOP_DELAY_MS);
        return { pid };
    }

    dispose(): void {
        this.disposed = true;
        void this.closeAll();
        this.eventLog.dispose();
    }

    private envPort(): number | undefined {
        return localProxyPort(proxyFromEnv(process.env));
    }

    /** 원격에서 목적지들에 직접 연결해 본다. 하나라도 닿으면 direct, 모두 닿지 않으면 blocked, 목적지가 없으면 unknown. */
    private checkInternet(targets: RelayTarget[]): Promise<RelayInternet> {
        if (targets.length === 0) {
            return Promise.resolve('unknown');
        }
        const key = targets.map((target) => `${target.host}:${target.port}`).join(' ');
        const now = Date.now();
        if (this.internetProbe && this.internetProbe.key === key && now - this.internetProbe.at < INTERNET_REUSE_MS) {
            return this.internetProbe.result;
        }
        const result = Promise.all(targets.map((target) => adapter.canConnect(target.host, target.port, INTERNET_PROBE_MS))).then((reached): RelayInternet => (reached.some(Boolean) ? 'direct' : 'blocked'));
        this.internetProbe = { key, at: now, result };
        void result.then((internet) => this.log.info(`relay: direct connection check (${key}): ${internet}`));
        return result;
    }

    private setState(state: RelayProxyState): void {
        if (this.state !== state) {
            this.state = state;
            this.log.info(`relay: proxy ${state}${this.proxyPort ? ` on port ${this.proxyPort}` : ''}`);
            this.eventLog.push({ kind: 'proxyState', proxy: state });
        }
    }

    private async closeAll(): Promise<void> {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        const proxy = this.proxy;
        this.proxy = undefined;
        this.proxyPort = undefined;
        await Promise.all([proxy ? adapter.closeServer(proxy) : Promise.resolve(), this.closeEndpoint()]);
    }

    /** 터널 입구와 대기 터널 연결을 닫는다. 잇고 있는 연결은 끝날 때까지 둔다. */
    private async closeEndpoint(): Promise<void> {
        const server = this.endpoint?.server;
        this.endpoint = undefined;
        for (const link of this.idle) {
            link.destroy();
        }
        this.idle = [];
        this.idleGuards.clear();
        if (server) {
            await adapter.closeServer(server);
        }
    }

    /** 프록시 포트를 연다. 같은 사용자의 다른 창이 쓰면 기다렸다 이어받고, 다른 프로그램이 쓰면 conflict 로 알린다. */
    private async openProxy(port: number): Promise<void> {
        if (this.disposed || (this.proxy && this.proxyPort === port) || (this.retryTimer && this.proxyPort === port)) {
            return;
        }
        this.proxyPort = port;
        const server = createServer((socket) => void this.handleClient(socket, port));
        if ((await adapter.listenLoopback(server, port)) === 'listening') {
            server.on('error', (err) => this.log.error(`relay: proxy server error: ${err}`));
            this.proxy = server;
            this.setState('serving');
            return;
        }
        const ours = await adapter.probeStatus(port, STATUS_PROBE_MS);
        this.setState(ours ? 'standby' : 'conflict');
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            if (this.proxyPort === port) {
                this.proxyPort = undefined;
                void this.openProxy(port).catch((err) => this.log.error(`relay: could not open the proxy: ${err}`));
            }
        }, ours ? STANDBY_RETRY_MS : CONFLICT_RETRY_MS);
    }

    /** 터널 입구를 열고 포트 전달을 만든다. 창마다 한 번 연다. */
    private async openEndpoint(): Promise<{ server: net.Server; uri: string; token: Buffer }> {
        if (this.endpoint) {
            return this.endpoint;
        }
        const token = randomBytes(TOKEN_BYTES);
        const server = createServer((socket) => void this.acceptLink(socket, token));
        await adapter.listenLoopback(server, 0);
        server.on('error', (err) => this.log.error(`relay: tunnel endpoint error: ${err}`));
        const uri = await adapter.externalUri(adapter.serverPort(server));
        this.endpoint = { server, uri, token };
        this.log.info(`relay: tunnel endpoint on port ${adapter.serverPort(server)}`);
        return this.endpoint;
    }

    /** PC 가 연 터널 연결을 받는다. 토큰이 맞으면 대기 연결로 둔다. VS Code 가 포트를 확인하려고 보내는 요청 등은 닫는다. */
    private async acceptLink(socket: net.Socket, token: Buffer): Promise<void> {
        socket.on('error', (err) => this.log.debug(`relay: tunnel connection error: ${err}`));
        socket.setNoDelay(true);
        try {
            const { value, rest } = await adapter.readLine(socket, HELLO_WAIT_MS);
            const hello = parseRelayHello(value);
            const given = hello ? Buffer.from(hello.token, TOKEN_ENCODING) : Buffer.alloc(0);
            if (!hello || hello.hello !== RELAY_WIRE_VERSION || given.length !== token.length || !timingSafeEqual(given, token) || rest.length > 0) {
                socket.destroy();
                return;
            }
            socket.write(encodeRelayMessage({ ready: true }));
            this.addLink(socket);
        } catch {
            socket.destroy();
        }
    }

    private addLink(socket: net.Socket): void {
        const waiter = this.linkWaiters.shift();
        if (waiter) {
            waiter(socket);
            return;
        }
        if (this.idle.length >= MAX_IDLE_LINKS) {
            socket.destroy();
            return;
        }
        // 대기 중에는 데이터가 오지 않는다. 오면 약속을 어긴 것이므로 닫는다. 흘려 읽어야 닫힘도 바로 알 수 있다.
        const onData = (): void => {
            socket.destroy();
        };
        const onClose = (): void => this.removeLink(socket);
        socket.on('data', onData);
        socket.on('close', onClose);
        this.idleGuards.set(socket, { onData, onClose });
        this.idle.push(socket);
        socket.resume();
    }

    private removeLink(socket: net.Socket): void {
        const guard = this.idleGuards.get(socket);
        if (guard) {
            socket.off('data', guard.onData);
            socket.off('close', guard.onClose);
            this.idleGuards.delete(socket);
        }
        this.idle = this.idle.filter((link) => link !== socket);
    }

    /** 대기 터널 연결 하나를 꺼낸다. 없으면 LINK_WAIT_MS 동안 기다린다. */
    private takeLink(): Promise<net.Socket | undefined> {
        const link = this.idle.shift();
        if (link) {
            this.removeLink(link);
            link.pause();
            return Promise.resolve(link);
        }
        return new Promise((resolve) => {
            const waiter = (socket: net.Socket): void => {
                clearTimeout(timer);
                resolve(socket);
            };
            const timer = setTimeout(() => {
                const index = this.linkWaiters.indexOf(waiter);
                if (index !== -1) {
                    this.linkWaiters.splice(index, 1);
                }
                resolve(undefined);
            }, LINK_WAIT_MS);
            this.linkWaiters.push(waiter);
        });
    }

    /** Linux 에서 연결한 쪽이 이 확장 호스트와 같은 사용자인지 확인한다. 다른 OS 는 확인하지 못하므로 받는다. */
    private async isSameUser(socket: net.Socket, port: number): Promise<boolean> {
        if (process.platform !== LINUX_PLATFORM || this.uid === undefined || socket.remotePort === undefined) {
            return true;
        }
        const owner = await adapter.socketOwnerUid(socket.remotePort, port);
        if (owner === 'unsupported') {
            if (!this.uidWarned) {
                this.uidWarned = true;
                this.log.warn('relay: cannot read /proc/net/tcp; connections from other users on this host are not refused');
            }
            return true;
        }
        if (owner !== this.uid) {
            this.log.warn(`relay: refused a connection from ${owner === undefined ? 'an unknown user' : `uid ${owner}`}`);
            return false;
        }
        return true;
    }

    private async handleClient(client: net.Socket, port: number): Promise<void> {
        client.on('error', (err) => this.log.debug(`relay: client connection error: ${err}`));
        client.setNoDelay(true);
        try {
            if (!(await this.isSameUser(client, port))) {
                client.end(plainResponse(403, 'Forbidden', 'This proxy belongs to another user.\n'));
                return;
            }
            const { value: head, rest } = await adapter.readHead(client, MAX_HEAD_BYTES, HEAD_WAIT_MS);
            const request = parseProxyHead(head);
            if (request.kind === 'status') {
                client.end(plainResponse(200, 'OK', JSON.stringify({ agent: STATUS_AGENT, pid: process.pid }), 'application/json'));
                return;
            }
            if (request.kind === 'invalid') {
                this.log.debug(`relay: rejected a request: ${request.reason}`);
                client.end(plainResponse(400, 'Bad Request', `${request.reason}\n`));
                return;
            }
            const toUpstream = request.kind === 'forward' ? Buffer.concat([Buffer.from(request.head, 'latin1'), rest]) : rest;
            const reply = request.kind === 'connect' ? Buffer.from(CONNECT_ESTABLISHED) : Buffer.alloc(0);
            await this.waitForLocal();
            if (this.attached && isRelayAllowed(request.host, request.port, this.rules)) {
                await this.relay(client, request.host, request.port, toUpstream, reply);
            } else {
                await this.direct(client, request.host, request.port, toUpstream, reply);
            }
        } catch (err) {
            this.log.debug(`relay: request failed: ${err}`);
            client.destroy();
        }
    }

    /** 로컬 확장이 아직 붙지 않았으면 잠시 기다린다. 끝내 오지 않으면 붙을 때까지 기다리지 않는다. */
    private async waitForLocal(): Promise<void> {
        if (this.attached || this.localAbsent) {
            return;
        }
        await new Promise<void>((resolve) => {
            const wake = (): void => {
                clearTimeout(timer);
                this.attachWaiters.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, ATTACH_WAIT_MS);
            this.attachWaiters.add(wake);
        });
        if (!this.attached && !this.localAbsent) {
            this.localAbsent = true;
            this.log.warn('relay: the local extension did not connect; connecting directly from the remote host until it does');
        }
    }

    /** 터널로 PC 에 넘긴다. 답하지 않는 터널 연결(PC 쪽에서 끊긴 것)은 버리고 다른 연결로 다시 해 본다. */
    private async relay(client: net.Socket, host: string, port: number, toUpstream: Buffer, reply: Buffer): Promise<void> {
        for (let attempt = 1; attempt <= MAX_LINK_ATTEMPTS; attempt += 1) {
            const link = await this.takeLink();
            if (!link) {
                this.fail(client, 'relayFailed', host, port, 'No connection from this computer is available. Check that the window on this computer is still connected.');
                return;
            }
            const result = await this.openOnLink(link, host, port);
            if (result.kind === 'dead') {
                link.destroy();
                this.log.debug(`relay: a tunnel connection did not answer (${attempt}/${MAX_LINK_ATTEMPTS}); trying another`);
                continue;
            }
            if (result.kind === 'failed') {
                link.destroy();
                this.fail(client, 'relayFailed', host, port, result.reason);
                return;
            }
            if (client.destroyed) {
                link.destroy();
                return;
            }
            this.logRoute(`${host}:${port} via this computer`);
            if (reply.length > 0) {
                client.write(reply);
            }
            adapter.bridgeFramed(client, link, toUpstream, result.rest, { closesLink: true, onProblem: (message) => this.log.debug(`relay: ${host}:${port}: ${message}`) });
            return;
        }
        this.fail(client, 'relayFailed', host, port, 'The connections from this computer did not answer. Check that the window on this computer is still connected.');
    }

    /** 터널 연결 하나로 목적지를 열어 달라고 한다. accepted 가 제때 오지 않으면 dead 다. */
    private async openOnLink(link: net.Socket, host: string, port: number): Promise<{ kind: 'opened'; rest: Buffer } | { kind: 'dead' } | { kind: 'failed'; reason: string }> {
        link.write(encodeRelayMessage({ open: { host, port } }));
        let first: { value: string; rest: Buffer };
        try {
            first = await adapter.readLine(link, ACCEPT_WAIT_MS);
        } catch {
            return { kind: 'dead' };
        }
        const refused = parseRelayOpened(first.value);
        if (refused) {
            return { kind: 'failed', reason: refused.opened ? 'The computer sent an invalid reply.' : (refused.error ?? 'The computer refused the connection.') };
        }
        if (!parseRelayAccepted(first.value)) {
            // bye 등: PC 가 이 연결을 정리하는 중이었다.
            return { kind: 'dead' };
        }
        try {
            const second = await adapter.readLine(link, OPEN_WAIT_MS, first.rest);
            const opened = parseRelayOpened(second.value);
            return opened?.opened ? { kind: 'opened', rest: second.rest } : { kind: 'failed', reason: opened?.error ?? 'The computer sent an invalid reply.' };
        } catch (err) {
            return { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
        }
    }

    /** 원격에서 직접 연결한다. */
    private async direct(client: net.Socket, host: string, port: number, toUpstream: Buffer, reply: Buffer): Promise<void> {
        let upstream: net.Socket;
        try {
            upstream = await adapter.connectDirect(host, port, DIRECT_CONNECT_MS);
        } catch (err) {
            this.fail(client, 'directFailed', host, port, err instanceof Error ? err.message : String(err));
            return;
        }
        upstream.on('error', (err) => this.log.debug(`relay: direct connection error: ${err}`));
        upstream.setNoDelay(true);
        this.logRoute(`${host}:${port} directly`);
        adapter.bridge(client, upstream, toUpstream, reply);
    }

    /** 요청 경로를 남긴다. 같은 목적지와 경로는 처음 한 번만 info 로 남긴다. */
    private logRoute(route: string): void {
        if (this.loggedRoutes.has(route)) {
            this.log.debug(`relay: ${route}`);
            return;
        }
        if (this.loggedRoutes.size >= MAX_LOGGED_ROUTES) {
            this.loggedRoutes.clear();
        }
        this.loggedRoutes.add(route);
        this.log.info(`relay: ${route}`);
    }

    private fail(client: net.Socket, kind: 'relayFailed' | 'directFailed', host: string, port: number, reason: string): void {
        this.log.warn(`relay: ${kind === 'relayFailed' ? 'relaying' : 'connecting directly to'} ${host}:${port} failed: ${reason}`);
        this.eventLog.push({ kind, host, port, reason }, `${kind} ${host}:${port}`);
        client.end(plainResponse(502, 'Bad Gateway', `${reason}\n`));
    }
}
