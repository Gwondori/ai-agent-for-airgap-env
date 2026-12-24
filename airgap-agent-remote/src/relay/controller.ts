/**
 * Internet relay on the remote host.
 *
 * Proxy: receives requests at `http://127.0.0.1:<port>` given to the remote server through `http_proxy` and `https_proxy`. One instance of this extension runs per window
 * (extension host) of the same remote server, but there is only one port, so the window that opens it first serves (`serving`) and the others wait and take over when that window closes (`standby`).
 * Domains in the relay list are passed to the local machine through the tunnel, and the rest connect directly from the remote host. If the local extension does not connect (it was removed or is still starting),
 * it waits a short time and then connects directly, so that leftover settings do not block other programs on the remote host.
 * On Linux, the uid of the connecting side is checked so that other users on the same remote host cannot use this proxy.
 *
 * Tunnel: opens an arbitrary port on 127.0.0.1 to the local machine with `asExternalUri`. The local extension pre-opens connections to it (checking a token),
 * and when the proxy receives a request to pass through the tunnel, it uses one of them for that request only. The local machine checks the relay list again and connects to the destination.
 * The tunnel does not tell this side when the local machine closes, so connections that the local machine does not answer in time are dropped and another one is used. Data is exchanged in frames and
 * this side closes the tunnel connection (`RelayFrame` in `airgap-agent-common/relay`).
 *
 * Direct connection check: when the local extension asks for the status, the remote host tries to connect directly to a few destinations in the relay list. If none is reachable, it is treated as an air-gapped network,
 * and the local extension shows turning on the relay as a required task.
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

/** Time to wait for the local extension to connect. After it passes, connections are made directly until it connects. */
const ATTACH_WAIT_MS = 15_000;
/** Time to wait for a tunnel connection to appear. */
const LINK_WAIT_MS = 15_000;
/** Time to wait for the local machine to answer `accepted` after `open` is sent. If exceeded, that tunnel connection is treated as broken and another one is used. */
const ACCEPT_WAIT_MS = 3_000;
/** Number of tunnel connections to try for one request. */
const MAX_LINK_ATTEMPTS = 4;
/** Time to wait for the local machine to say it connected to the destination. Longer than the connection timeout on the local side. */
const OPEN_WAIT_MS = 20_000;
const DIRECT_CONNECT_MS = 10_000;
const HEAD_WAIT_MS = 30_000;
const MAX_HEAD_BYTES = 64 * 1024;
const HELLO_WAIT_MS = 10_000;
/** Retry interval for opening when another window of the same user uses the port, or another program does. */
const STANDBY_RETRY_MS = 3_000;
const CONFLICT_RETRY_MS = 30_000;
const STATUS_PROBE_MS = 2_000;
/** Wait time per destination in the direct connection check, and how long the same check result is reused. */
const INTERNET_PROBE_MS = 3_000;
const INTERNET_REUSE_MS = 60_000;
/** Upper limit of idle tunnel connections to keep. Extra ones are closed. */
const MAX_IDLE_LINKS = 32;
/** Number of candidate fixed ports. */
const PORT_CANDIDATES = 50;
/** Number of events to keep, and the time during which the same event is not reported again. */
const MAX_EVENTS = 100;
/** Upper limit of destinations whose route (tunnel or direct) was logged at info level. When exceeded, counting starts over. */
const MAX_LOGGED_ROUTES = 1000;
const EVENT_REPEAT_MS = 60_000;
const TOKEN_BYTES = 32;
const TOKEN_ENCODING = 'hex';
const LINUX_PLATFORM = 'linux';
/** Wait before stopping the server. Lets the command response reach the local machine first. */
const SERVER_STOP_DELAY_MS = 500;
const SERVER_STOP_SIGNAL = 'SIGTERM';
const RESTART_MESSAGE = 'The remote VS Code Server was not started with the relay settings. Restart the remote server and try again.';

interface EventEntry {
    seq: number;
    event: RelayEvent;
}

/** Collects events from the remote host with sequence numbers and hands them to waiting requests. */
class EventLog {
    private seq = 0;
    private entries: EventEntry[] = [];
    private readonly waiters = new Set<() => void>();
    private readonly recent = new Map<string, number>();

    /** Adds an event. An event with the same `key` is not added again within `EVENT_REPEAT_MS`. */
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

    /** Returns the events after `after`. If there are none, waits up to `waitMs` for one. If the remote extension restarted and the numbers are ahead, it starts from the beginning. */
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
    /** The local extension connected with `relayStart`. */
    private attached = false;
    /** Waited for the local extension but it did not come. Connects directly without waiting until it connects. */
    private localAbsent = false;
    private readonly attachWaiters = new Set<() => void>();
    private proxy: net.Server | undefined;
    private proxyPort: number | undefined;
    private state: RelayProxyState = 'stopped';
    private retryTimer: NodeJS.Timeout | undefined;
    private endpoint: { server: net.Server; uri: string; token: Buffer } | undefined;
    private idle: net.Socket[] = [];
    /** Handler attached to an idle tunnel connection. Removed before the connection is used. */
    private readonly idleGuards = new Map<net.Socket, { onData: () => void; onClose: () => void }>();
    private readonly linkWaiters: ((link: net.Socket) => void)[] = [];
    private uidWarned = false;
    private disposed = false;
    /** Destinations whose route was logged at info level. To show which domains are used, each destination is logged at info only the first time and at debug afterwards. */
    private readonly loggedRoutes = new Set<string>();
    /** Last direct connection check. Not checked again if the destinations are the same and it is within `INTERNET_REUSE_MS`. */
    private internetProbe: { key: string; at: number; result: Promise<RelayInternet> } | undefined;

    constructor(private readonly storageDir: string) {}

    /**
     * If the remote server started with the recorded port, the proxy opens without waiting for the local extension, to also accept requests that arrive as soon as the window opens.
     * If the relay was turned off but the remote server still uses that port (the window was only reloaded, not restarted), the proxy opens and everything connects directly.
     * If it did not open, programs on the remote host would fail connecting to a closed port.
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
            // Connect directly without waiting for the local extension. When the local extension turns the relay on again and connects, requests are passed on from then.
            this.localAbsent = true;
            this.log.info(`relay: the relay is off, but the remote server still uses port ${envPort}; connecting directly until the remote server restarts`);
            await this.openProxy(envPort);
        }
    }

    /**
     * Decides and records the fixed port. Unless `renew`, it reuses the port that was turned on, and then the port that was turned off but is still used by the server, in that order.
     * Reusing a port that was turned off lets the relay turn on again without restarting the remote server.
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

    /** Relay status. If the request has destinations to check, it also includes the result of trying to connect to them directly from the remote host (up to `INTERNET_PROBE_MS`). */
    async status(request: unknown): Promise<RelayRemoteStatus> {
        const envProxy = proxyFromEnv(process.env);
        const envPort = localProxyPort(envProxy);
        const record = await adapter.readRecord(this.storageDir);
        const ownProxy = envPort !== undefined && (envPort === record.port || envPort === record.off || envPort === this.proxyPort);
        const internet = envProxy !== undefined && !ownProxy ? 'proxy' : await this.checkInternet(parseProbeTargets(request, RELAY_PROBE_MAX_TARGETS));
        return { envProxy, envPort, recordedPort: record.port, proxy: this.state, idleConnections: this.idle.length, internet };
    }

    /** The local extension connects. Receives the relay list and opens the proxy and the tunnel entrance. If already connected, only the relay list is replaced. */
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
     * Turns the relay off. Closes the tunnel and deletes the record. The remote server still knows this port as the proxy until it restarts,
     * so the proxy stays open and every request connects directly. A restarted server has no record and does not open the proxy.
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
        // If the remote server started with the port that was turned on, leave that port as `off`. Other windows of this server and reloaded windows also open the proxy and connect directly.
        await adapter.writeRecord(this.storageDir, { port: undefined, off: envPort !== undefined && envPort === record.port ? envPort : undefined });
        this.log.info('relay: turned off; the proxy connects directly until the remote server restarts');
    }

    /**
     * Stops the VS Code Server that started this extension host so it can restart with a new environment (`planServerStop`). It stops after a short delay following the response.
     * If the parent process is not server-main.js, nothing is stopped and an exception is thrown. Other windows using the same server are also disconnected and reconnect.
     */
    async restartServer(): Promise<RelayRestartResult> {
        const pid = process.ppid;
        const table = await adapter.listProcesses();
        const plan = planServerStop(pid, table);
        if (!plan) {
            const parent = table.find((entry) => entry.pid === pid)?.args.slice(0, 2).join(' ');
            throw new Error(`The VS Code Server process was not found (parent ${pid}: ${parent || 'unknown'}).`);
        }
        // The group that holds this extension host is stopped last. Stopping it first would prevent stopping the rest.
        const ownGroup = table.find((entry) => entry.pid === process.pid)?.groupId;
        // The plan already excludes them, but 0 and 1 can stop many processes with a single signal, so they are excluded again right before stopping.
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

    /** Tries to connect directly from the remote host to the destinations. `direct` if any is reachable, `blocked` if none is, `unknown` if there are no destinations. */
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

    /** Closes the tunnel entrance and idle tunnel connections. Connections being piped are left until they end. */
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

    /** Opens the proxy port. If another window of the same user uses it, waits and takes over; if another program uses it, reports `conflict`. */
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

    /** Opens the tunnel entrance and creates port forwarding. Opened once per window. */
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

    /** Accepts a tunnel connection opened by the local machine. If the token matches, it is kept as an idle connection. Requests that VS Code sends to check the port are closed. */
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
        // No data arrives while idle. If it does, the contract was broken, so the connection is closed. It is read in flowing mode so that a close is noticed right away.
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

    /** Takes one idle tunnel connection. If there is none, waits for `LINK_WAIT_MS`. */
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

    /** On Linux, checks whether the connecting side is the same user as this extension host. Other OSes cannot check, so the connection is accepted. */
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

    /** If the local extension has not connected yet, waits a short time. If it never comes, stops waiting until it connects. */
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

    /** Passes the request to the local machine through the tunnel. A tunnel connection that does not answer (closed on the local side) is dropped and another one is tried. */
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

    /** Asks the local machine to open the destination over one tunnel connection. It is dead if `accepted` does not arrive in time. */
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
            // `bye` etc.: the local machine was cleaning up this connection.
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

    /** Connects directly from the remote host. */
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

    /** Records the request route. The same destination and route is logged at info level only the first time. */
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
