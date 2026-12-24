/**
 * Socket helpers for the internet relay. Shared by the local extension and the remote extension. Does not depend on vscode.
 */

import * as net from 'node:net';

import type { RelayFrameKind } from './model';
import { encodeRelayFrameHeader, RelayFrameDecoder, takeRelayLine } from './service';

const HEAD_END = Buffer.from('\r\n\r\n');
/** Time to wait for the tunnel connection to close after the session ends. If exceeded, this side closes it. */
const LINK_CLOSE_WAIT_MS = 10_000;
/** Time to wait for the peer's end after this side's socket closed. If exceeded, a reset is sent and the session finishes. */
const LINGER_MS = 30_000;

type Take<T> = (buffer: Buffer) => { value: T; rest: Buffer } | 'tooLong' | undefined;

/**
 * Reads from a socket until take returns a value. The socket is paused after reading, so bytes that follow stay in rest and in the socket.
 * initial is bytes received earlier from this socket but not yet used. It is accepted because two messages may arrive at once.
 * Throws if it does not finish in time, is too long, or the socket closes.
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

/** Reads one control message line. */
export function readLine(socket: net.Socket, timeoutMs: number, initial: Buffer = Buffer.alloc(0)): Promise<{ value: string; rest: Buffer }> {
    return readUntil(socket, (buffer) => {
        const taken = takeRelayLine(buffer);
        return taken === 'tooLong' || taken === undefined ? taken : { value: taken.line, rest: Buffer.from(taken.rest) };
    }, timeoutMs, initial);
}

/** Reads the head of an HTTP request (up to the blank line). */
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
 * Joins two sockets. First sends the bytes received in advance (toB: bytes from a to send to b, toA: the reverse), then relays in both directions.
 * When one side ends, the other ends too, and when one closes with an error, the other is closed immediately.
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

/** Connects directly to the destination. */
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
 * Waits for the peer to close the socket. Received bytes are discarded. If it does not close within waitMs, this side closes it.
 * The tunnel does not tell the remote host about closes on the local side, so after writing the last message the local extension uses this to have the remote host close.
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
    /** When the session ends, this side closes the tunnel connection. True only on the remote side (the tunnel passes only closes on the remote side to the peer). */
    closesLink: boolean;
    /** Things to put in the debug log, such as wire protocol violations. */
    onProblem: (message: string) => void;
}

/**
 * Joins this side's socket (local: the client on the remote host, the destination on the local machine) and the tunnel connection (link) with data frames.
 * toLink is bytes received in advance from local, and fromLink is bytes received in advance from link.
 * - Data from local is sent as data frames, the end as end, and a close with an error as reset.
 * - Received data is written to local, end ends local (end), and reset closes local immediately.
 * - It finishes when both sides have exchanged end, or when reset passes. The remote host then closes link, and the local side waits for the remote host to close.
 * - If link closes before finishing, local is closed immediately. If the writing side backs up, the reading side is paused.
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
            // This side's socket is closed and can receive no more. Received frames are discarded while waiting for end, and if it does not come, finish with a reset.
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
