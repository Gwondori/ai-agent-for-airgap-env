/**
 * 인터넷 중계 소켓 도우미. 로컬 확장과 원격 확장이 같이 쓴다. vscode 에 의존하지 않는다.
 */

import * as net from 'node:net';

import type { RelayFrameKind } from './model';
import { encodeRelayFrameHeader, RelayFrameDecoder, takeRelayLine } from './service';

const HEAD_END = Buffer.from('\r\n\r\n');
/** 세션이 끝난 뒤 터널 연결이 닫히기를 기다리는 시간. 넘으면 이쪽에서 닫는다. */
const LINK_CLOSE_WAIT_MS = 10_000;
/** 이쪽 소켓이 닫힌 뒤 상대의 end 를 기다리는 시간. 넘으면 reset 을 보내고 끝낸다. */
const LINGER_MS = 30_000;

type Take<T> = (buffer: Buffer) => { value: T; rest: Buffer } | 'tooLong' | undefined;

/**
 * 소켓에서 take 가 값을 돌려줄 때까지 읽는다. 읽은 뒤 소켓을 멈춰 두므로 뒤따른 바이트는 rest 와 소켓에 남는다.
 * initial 은 앞서 이 소켓에서 받아 두었지만 아직 쓰지 않은 바이트다. 메시지 두 개가 한 번에 올 수 있어서 받는다.
 * 시간 안에 끝나지 않거나, 너무 길거나, 소켓이 닫히면 예외를 던진다.
 */
function readUntil<T>(socket: net.Socket, take: Take<T>, timeoutMs: number, initial: Buffer): Promise<{ value: T; rest: Buffer }> {
    const ready = take(initial);
    if (ready === 'tooLong') {
        return Promise.reject(new Error('the message is too long'));
    }
    if (ready) {
        socket.pause();
        return Promise.resolve(ready);
    }
    return new Promise((resolve, reject) => {
        let buffer = initial;
        let done = false;
        const finish = (err: Error | undefined, result?: { value: T; rest: Buffer }): void => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(timer);
            socket.off('data', onData);
            socket.off('close', onClose);
            socket.pause();
            if (err || !result) {
                reject(err ?? new Error('no data'));
            } else {
                resolve(result);
            }
        };
        const onData = (chunk: Buffer): void => {
            buffer = Buffer.concat([buffer, chunk]);
            const taken = take(buffer);
            if (taken === 'tooLong') {
                finish(new Error('the message is too long'));
            } else if (taken) {
                finish(undefined, taken);
            }
        };
        const onClose = (): void => finish(new Error('the connection closed'));
        const timer = setTimeout(() => finish(new Error('timed out')), timeoutMs);
        socket.on('data', onData);
        socket.on('close', onClose);
        socket.resume();
    });
}

/** 제어 메시지 한 줄을 읽는다. */
export function readLine(socket: net.Socket, timeoutMs: number, initial: Buffer = Buffer.alloc(0)): Promise<{ value: string; rest: Buffer }> {
    return readUntil(socket, (buffer) => {
        const taken = takeRelayLine(buffer);
        return taken === 'tooLong' || taken === undefined ? taken : { value: taken.line, rest: Buffer.from(taken.rest) };
    }, timeoutMs, initial);
}

/** HTTP 요청 첫머리(빈 줄 앞까지)를 읽는다. */
export function readHead(socket: net.Socket, maxBytes: number, timeoutMs: number): Promise<{ value: string; rest: Buffer }> {
    return readUntil(socket, (buffer) => {
        const end = buffer.indexOf(HEAD_END);
        if (end === -1) {
            return buffer.length > maxBytes ? 'tooLong' : undefined;
        }
        return end > maxBytes ? 'tooLong' : { value: buffer.subarray(0, end).toString('latin1'), rest: buffer.subarray(end + HEAD_END.length) };
    }, timeoutMs, Buffer.alloc(0));
}

/**
 * 두 소켓을 잇는다. 먼저 받아 둔 바이트(toB: a 에서 받아 b 로 보낼 것, toA: 반대)를 보낸 뒤 서로 흘린다.
 * 한쪽이 끝나면 다른 쪽도 끝내고, 오류로 닫히면 다른 쪽을 바로 닫는다.
 */
export function bridge(a: net.Socket, b: net.Socket, toB: Buffer, toA: Buffer): void {
    if (toB.length > 0) {
        b.write(toB);
    }
    if (toA.length > 0) {
        a.write(toA);
    }
    a.pipe(b);
    b.pipe(a);
    a.on('close', (hadError) => (hadError ? b.destroy() : b.end()));
    b.on('close', (hadError) => (hadError ? a.destroy() : a.end()));
}

/** 목적지에 직접 연결한다. */
export function connectDirect(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host, port });
        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`connecting to ${host}:${port} timed out`));
        }, timeoutMs);
        socket.once('connect', () => {
            clearTimeout(timer);
            socket.off('error', onError);
            resolve(socket);
        });
        const onError = (err: Error): void => {
            clearTimeout(timer);
            reject(err);
        };
        socket.once('error', onError);
    });
}

/**
 * 상대가 소켓을 닫기를 기다린다. 받는 바이트는 버린다. waitMs 안에 닫히지 않으면 이쪽에서 닫는다.
 * 터널은 로컬 쪽 닫힘을 원격에 전하지 않으므로, 로컬 확장은 마지막 메시지를 쓴 뒤 이것으로 원격이 닫게 한다.
 */
export function awaitPeerClose(socket: net.Socket, waitMs: number = LINK_CLOSE_WAIT_MS): void {
    if (socket.destroyed) {
        return;
    }
    const timer = setTimeout(() => socket.destroy(), waitMs);
    socket.once('close', () => clearTimeout(timer));
    socket.resume();
}

export interface FramedBridgeOptions {
    /** 세션이 끝나면 이쪽이 터널 연결을 닫는다. 원격 쪽만 true 다(터널은 원격 쪽 닫힘만 상대에게 전한다). */
    closesLink: boolean;
    /** 규약 위반처럼 디버그 로그에 남길 일. */
    onProblem: (message: string) => void;
}

/**
 * 이쪽 소켓(local: 원격은 클라이언트, 로컬은 목적지)과 터널 연결(link)을 데이터 틀로 잇는다.
 * toLink 는 local 에서 미리 받아 둔 바이트, fromLink 는 link 에서 미리 받아 둔 바이트다.
 * - local 의 데이터는 data 틀로, 끝남은 end 로, 오류로 닫힘은 reset 으로 보낸다.
 * - 받은 data 는 local 에 쓰고, end 는 local 을 끝내고(end), reset 은 local 을 바로 닫는다.
 * - 양쪽이 end 를 주고받거나 reset 이 오가면 끝난다. 원격은 이때 link 를 닫고, 로컬은 원격이 닫기를 기다린다.
 * - 끝나기 전에 link 가 닫히면 local 을 바로 닫는다. 쓰는 쪽이 밀리면 읽는 쪽을 멈춘다.
 */
export function bridgeFramed(local: net.Socket, link: net.Socket, toLink: Uint8Array, fromLink: Uint8Array, options: FramedBridgeOptions): void {
    const decoder = new RelayFrameDecoder();
    let sent = false;
    let received = false;
    let finished = false;
    let lingerTimer: NodeJS.Timeout | undefined;
    let waitingLinkDrain = false;
    let waitingLocalDrain = false;

    const write = (kind: RelayFrameKind, payload?: Uint8Array): boolean => {
        if (link.destroyed || !link.writable) {
            return true;
        }
        const header = encodeRelayFrameHeader(kind, payload?.length ?? 0);
        if (!payload) {
            return link.write(header);
        }
        link.cork();
        link.write(header);
        const flushed = link.write(payload);
        link.uncork();
        return flushed;
    };
    const finish = (): void => {
        if (finished) {
            return;
        }
        finished = true;
        clearTimeout(lingerTimer);
        if (options.closesLink && !link.destroyed) {
            link.end();
        }
        awaitPeerClose(link);
    };
    const abort = (sendReset: boolean): void => {
        if (sendReset && !sent) {
            write('reset');
        }
        sent = true;
        received = true;
        local.destroy();
        finish();
    };
    const sendEnd = (): void => {
        if (sent) {
            return;
        }
        sent = true;
        write('end');
        if (received) {
            finish();
        }
    };
    const onLocalData = (chunk: Uint8Array): void => {
        if (sent || write('data', chunk) || waitingLinkDrain) {
            return;
        }
        waitingLinkDrain = true;
        local.pause();
        link.once('drain', () => {
            waitingLinkDrain = false;
            local.resume();
        });
    };
    const onLinkData = (chunk: Uint8Array): void => {
        if (finished) {
            return;
        }
        const frames = decoder.push(chunk);
        if (frames === 'invalid') {
            options.onProblem('received an invalid frame');
            abort(true);
            return;
        }
        for (const frame of frames) {
            if (received) {
                return;
            }
            if (frame.kind === 'reset') {
                abort(false);
                return;
            }
            if (frame.kind === 'end') {
                received = true;
                local.end();
                if (sent) {
                    finish();
                }
                continue;
            }
            if (local.destroyed || !local.writable || local.write(frame.payload) || waitingLocalDrain) {
                continue;
            }
            waitingLocalDrain = true;
            link.pause();
            local.once('drain', () => {
                waitingLocalDrain = false;
                link.resume();
            });
        }
    };

    local.on('data', onLocalData);
    local.on('end', sendEnd);
    local.on('close', (hadError) => {
        if (hadError) {
            abort(true);
            return;
        }
        sendEnd();
        if (!received && !finished) {
            // 이쪽 소켓이 닫혀 더 받을 수 없다. 받는 틀은 버리면서 end 를 기다리고, 오지 않으면 reset 으로 끝낸다.
            if (waitingLocalDrain) {
                waitingLocalDrain = false;
                link.resume();
            }
            lingerTimer = setTimeout(() => abort(true), LINGER_MS);
        }
    });
    link.on('data', onLinkData);
    link.on('close', () => {
        if (!finished) {
            abort(false);
        }
    });

    if (link.destroyed || local.destroyed) {
        abort(!link.destroyed);
        return;
    }
    if (toLink.length > 0) {
        onLocalData(toLink);
    }
    if (fromLink.length > 0) {
        onLinkData(fromLink);
    }
    if (!waitingLinkDrain) {
        local.resume();
    }
    if (!waitingLocalDrain) {
        link.resume();
    }
}
