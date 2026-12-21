/**
 * 인터넷 중계 소켓 도우미. 로컬 확장과 원격 확장이 같이 쓴다. vscode 에 의존하지 않는다.
 */

import * as net from 'node:net';

import { takeRelayLine } from './service';

const HEAD_END = Buffer.from('\r\n\r\n');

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
