/**
 * 터널 연결 묶음(로컬 쪽 입출력). 원격 터널 입구(포트 전달된 로컬 주소)로 연결을 몇 개 미리 열어 둔다.
 * 원격 프록시가 연결 하나에 목적지를 보내면, 허용 목록을 이 PC 에서 다시 확인하고 목적지에 연결해 잇는다.
 * 쓰인 연결은 바로 새로 채운다. 원격이 보내는 목적지는 믿지 않는다. 허용 목록 밖이면 연결하지 않는다.
 * 터널은 이쪽에서 닫은 것을 원격에 전하지 않으므로 터널 연결은 먼저 닫지 않는다. 마지막 메시지(bye, opened false)를 쓰고 원격이 닫기를 기다린다.
 */

import type * as net from 'node:net';

import { encodeRelayMessage, parseRelayOpen, parseRelayReady } from 'airgap-agent-common/relay-service';
import { RELAY_WIRE_VERSION } from 'airgap-agent-common/relay';
import { awaitPeerClose, bridgeFramed, connectDirect, readLine } from 'airgap-agent-common/relay-socket';
import type * as vscode from 'vscode';

import type { RelayEndpoint } from './model';

const ENDPOINT_CONNECT_MS = 10_000;
const READY_WAIT_MS = 10_000;
/** 대기 연결을 이 시간마다 새로 연다. 오래 놀아 끊긴 연결을 쓰지 않으려는 것이다. */
const IDLE_RECYCLE_MS = 10 * 60_000;
/** 목적지 연결 제한 시간. 원격이 답을 기다리는 시간(20초)보다 짧다. */
const TARGET_CONNECT_MS = 15_000;
/** 연결 실패가 이어질 때 다시 시도하는 간격(처음과 최대). */
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 30_000;
/** 연달아 이만큼 실패하면 터널 입구가 사라진 것으로 본다(원격 확장이 다시 시작함 등). */
const LOST_AFTER_FAILURES = 3;

export type RelayLog = Pick<vscode.LogOutputChannel, 'debug' | 'info' | 'warn' | 'error'>;

export interface RelayPoolOptions {
    endpoint: RelayEndpoint;
    token: string;
    /** 열어 둘 대기 연결 수. */
    idleTarget: number;
    /** 목적지가 허용 목록에 있는지. 설정이 바뀌어도 최신 목록을 보도록 함수로 받는다. */
    isAllowed: (host: string, port: number) => boolean;
    log: RelayLog;
    /** 터널 입구가 사라졌을 때 한 번 부른다. 묶음은 멈춘다. */
    onLost: () => void;
    /** 이 PC 가 목적지에 연결하지 못했을 때 부른다. */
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

    /** 지금 잇고 있는 연결 수. */
    activeConnections(): number {
        return this.active;
    }

    /** 대기 연결을 정리하고 더 열지 않는다. 잇고 있는 연결은 끝날 때까지 둔다. */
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

    /** 대기 연결 하나가 목적지를 받기를 기다렸다가 잇는다. initial 은 준비 메시지와 함께 온 바이트다. */
    private async serve(socket: net.Socket, initial: Buffer): Promise<void> {
        const { isAllowed, log, onTargetFailed } = this.options;
        let request: { value: string; rest: Buffer };
        try {
            request = await readLine(socket, IDLE_RECYCLE_MS, initial);
        } catch {
            // 오래 놀았거나 원격이 닫았다. 새로 채운다(원격이 사라졌으면 새로 여는 것이 실패해 알게 된다).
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

/** 놀던 터널 연결을 정리한다. bye 를 보내고 원격이 닫기를 기다린다(이쪽에서 닫으면 원격이 알지 못한다). */
function retire(socket: net.Socket): void {
    if (!socket.destroyed && socket.writable) {
        socket.write(encodeRelayMessage({ bye: true }));
    }
    awaitPeerClose(socket);
}
