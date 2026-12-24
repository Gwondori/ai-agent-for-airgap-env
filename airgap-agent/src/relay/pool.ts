/**
 * Pool of tunnel connections (local-side I/O). Opens a few connections in advance to the remote tunnel entrance (the port-forwarded local address).
 * When the remote proxy sends a destination on one connection, the relay list is checked again on this local machine, then the destination is connected and joined to it.
 * A used connection is refilled right away. Destinations sent by the remote host are not trusted. Nothing is connected when the destination is off the relay list.
 * The tunnel does not tell the remote host about closes made on this side, so tunnel connections are not closed first. A last message (bye, opened false) is written and the remote host is waited on to close.
 */

import type * as net from 'node:net';

import { encodeRelayMessage, parseRelayOpen, parseRelayReady } from 'airgap-agent-common/relay-service';
import { RELAY_WIRE_VERSION } from 'airgap-agent-common/relay';
import { awaitPeerClose, bridgeFramed, connectDirect, readLine } from 'airgap-agent-common/relay-socket';
import type * as vscode from 'vscode';

import type { RelayEndpoint } from './model';

const ENDPOINT_CONNECT_MS = 10_000;
const READY_WAIT_MS = 10_000;
/** Reopens the idle connections at this interval, to avoid using connections that were cut after sitting idle for long. */
const IDLE_RECYCLE_MS = 10 * 60_000;
/** Time limit for connecting to the destination. Shorter than the time the remote host waits for a reply (20 seconds). */
const TARGET_CONNECT_MS = 15_000;
/** Retry interval (initial and maximum) while connection failures continue. */
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 30_000;
/** After this many failures in a row, the tunnel entrance is considered gone (the remote extension restarted, for example). */
const LOST_AFTER_FAILURES = 3;

export type RelayLog = Pick<vscode.LogOutputChannel, 'debug' | 'info' | 'warn' | 'error'>;

export interface RelayPoolOptions {
    endpoint: RelayEndpoint;
    token: string;
    /** Number of idle connections to keep open. */
    idleTarget: number;
    /** Whether the destination is on the relay list. Taken as a function so the latest list is seen even if the setting changes. */
    isAllowed: (host: string, port: number) => boolean;
    log: RelayLog;
    /** Called once when the tunnel entrance is gone. The pool stops. */
    onLost: () => void;
    /** Called when this local machine could not connect to the destination. */
    onTargetFailed: (host: string, port: number, reason: string) => void;
}

export class RelayPool {
    private idle = new Set<net.Socket>();
    private pending = 0;
    private active = 0;
    private failures = 0;
    private stopped = false;
    private retryTimer: NodeJS.Timeout | undefined;

    constructor(private readonly options: RelayPoolOptions) {}

    start(): void {
        this.fill();
    }

    /** Number of connections currently being joined. */
    activeConnections(): number {
        return this.active;
    }

    /** Cleans up idle connections and opens no more. Connections being joined are left until they end. */
    stop(): void {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        for (const socket of this.idle) {
            retire(socket);
        }
        this.idle.clear();
    }

    private fill(): void {
        if (this.stopped || this.retryTimer) {
            return;
        }
        while (this.idle.size + this.pending < this.options.idleTarget) {
            void this.open();
        }
    }

    private async open(): Promise<void> {
        const { endpoint, token, log } = this.options;
        this.pending += 1;
        let socket: net.Socket | undefined;
        let rest: Buffer;
        try {
            socket = await connectDirect(endpoint.host, endpoint.port, ENDPOINT_CONNECT_MS);
            socket.on('error', (err) => log.debug(`relay: tunnel connection error: ${err}`));
            socket.setNoDelay(true);
            socket.setKeepAlive(true);
            socket.write(encodeRelayMessage({ hello: RELAY_WIRE_VERSION, token }));
            const ready = await readLine(socket, READY_WAIT_MS);
            if (!parseRelayReady(ready.value)) {
                throw new Error('the remote host sent an invalid reply');
            }
            rest = ready.rest;
        } catch (err) {
            this.pending -= 1;
            socket?.destroy();
            this.failed(err);
            return;
        }
        this.pending -= 1;
        this.failures = 0;
        if (this.stopped) {
            socket.destroy();
            return;
        }
        this.idle.add(socket);
        void this.serve(socket, rest);
    }

    private failed(err: unknown): void {
        if (this.stopped) {
            return;
        }
        this.failures += 1;
        this.options.log.debug(`relay: could not open a tunnel connection (${this.failures}): ${err}`);
        if (this.failures >= LOST_AFTER_FAILURES) {
            this.options.log.warn(`relay: the tunnel to the remote host is gone: ${err}`);
            this.stop();
            this.options.onLost();
            return;
        }
        if (!this.retryTimer) {
            const wait = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1));
            this.retryTimer = setTimeout(() => {
                this.retryTimer = undefined;
                this.fill();
            }, wait);
        }
    }

    /** Waits for one idle connection to receive its destination, then joins it. initial is the bytes that arrived with the ready message. */
    private async serve(socket: net.Socket, initial: Buffer): Promise<void> {
        const { isAllowed, log, onTargetFailed } = this.options;
        let request: { value: string; rest: Buffer };
        try {
            request = await readLine(socket, IDLE_RECYCLE_MS, initial);
        } catch {
            // The connection sat idle for long or the remote host closed it. Refill (if the remote host is gone, opening a new one fails and that tells us).
            this.idle.delete(socket);
            retire(socket);
            this.fill();
            return;
        }
        this.idle.delete(socket);
        this.fill();
        const open = parseRelayOpen(request.value);
        if (!open) {
            retire(socket);
            return;
        }
        const { host, port } = open.open;
        if (!isAllowed(host, port)) {
            log.warn(`relay: refused ${host}:${port}, which is not on the relay list on this computer`);
            socket.write(encodeRelayMessage({ opened: false, error: `${host}:${port} is not on the relay list on this computer.` }));
            awaitPeerClose(socket);
            return;
        }
        socket.write(encodeRelayMessage({ accepted: true }));
        let target: net.Socket;
        try {
            target = await connectDirect(host, port, TARGET_CONNECT_MS);
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            log.warn(`relay: this computer could not connect to ${host}:${port}: ${reason}`);
            onTargetFailed(host, port, reason);
            socket.write(encodeRelayMessage({ opened: false, error: `This computer could not connect to ${host}:${port}: ${reason}` }));
            awaitPeerClose(socket);
            return;
        }
        target.on('error', (err) => log.debug(`relay: target connection error: ${err}`));
        target.setNoDelay(true);
        socket.write(encodeRelayMessage({ opened: true }));
        log.debug(`relay: ${host}:${port} connected`);
        this.active += 1;
        target.once('close', () => {
            this.active -= 1;
        });
        bridgeFramed(target, socket, Buffer.alloc(0), request.rest, { closesLink: false, onProblem: (message) => log.debug(`relay: ${host}:${port}: ${message}`) });
    }
}

/** Cleans up an idle tunnel connection. Sends bye and waits for the remote host to close (if this side closes, the remote host does not know). */
function retire(socket: net.Socket): void {
    if (!socket.destroyed && socket.writable) {
        socket.write(encodeRelayMessage({ bye: true }));
    }
    awaitPeerClose(socket);
}
