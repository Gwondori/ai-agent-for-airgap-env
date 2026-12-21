/**
 * 원격 중계 입출력. 소켓 읽기와 잇기, /proc 읽기, 포트 확인, 포트 전달, 원격 기록 파일을 다룬다.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { findSocketUid, STATUS_AGENT, STATUS_PATH } from './service';

export { bridge, connectDirect, readHead, readLine } from 'airgap-agent-common/relay-socket';

const LOOPBACK = '127.0.0.1';
const PROC_TCP_TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];
const EPHEMERAL_RANGE_FILE = '/proc/sys/net/ipv4/ip_local_port_range';
const RECORD_FILE = 'relay.json';
const TEXT_ENCODING = 'utf8';
const ADDRESS_IN_USE = 'EADDRINUSE';
/** 상태 확인 응답을 읽을 최대 크기. */
const STATUS_MAX_BYTES = 4096;

/** 루프백 서버를 연다. 포트를 이미 누가 쓰면 inUse. */
export function listenLoopback(server: net.Server, port: number): Promise<'listening' | 'inUse'> {
    return new Promise((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException): void => {
            server.off('listening', onListening);
            if (err.code === ADDRESS_IN_USE) {
                resolve('inUse');
            } else {
                reject(err);
            }
        };
        const onListening = (): void => {
            server.off('error', onError);
            resolve('listening');
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, LOOPBACK);
    });
}

/** 루프백 포트를 지금 열 수 있으면 true. */
export async function isPortFree(port: number): Promise<boolean> {
    const server = net.createServer();
    try {
        return (await listenLoopback(server, port)) === 'listening';
    } catch {
        return false;
    } finally {
        server.close();
    }
}

/** 열린 서버의 포트. */
export function serverPort(server: net.Server): number {
    const address = server.address();
    if (typeof address !== 'object' || address === null) {
        throw new Error('the server is not listening on a TCP port');
    }
    return address.port;
}

export function closeServer(server: net.Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

/** 그 포트를 이 확장의 같은 사용자 프록시가 쓰고 있으면 true. 다른 프로그램이거나 다른 사용자면 false. */
export function probeStatus(port: number, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect({ host: LOOPBACK, port });
        let body = '';
        const finish = (result: boolean): void => {
            clearTimeout(timer);
            socket.destroy();
            resolve(result);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.setEncoding(TEXT_ENCODING);
        socket.on('connect', () => socket.write(`GET ${STATUS_PATH} HTTP/1.1\r\nHost: ${LOOPBACK}:${port}\r\n\r\n`));
        socket.on('data', (chunk: string) => {
            body += chunk;
            if (body.length > STATUS_MAX_BYTES) {
                finish(false);
            }
        });
        socket.on('error', () => finish(false));
        socket.on('end', () => {
            const json = body.slice(body.indexOf('\r\n\r\n') + 4);
            try {
                finish(body.startsWith('HTTP/1.1 200') && (JSON.parse(json) as { agent?: unknown }).agent === STATUS_AGENT);
            } catch {
                finish(false);
            }
        });
    });
}

/**
 * 루프백 연결을 연 쪽의 uid. Linux 에서 /proc/net/tcp(·tcp6)로 찾는다.
 * 표를 읽을 수 없는 OS 면 unsupported, 표는 읽었지만 연결이 없으면 undefined.
 */
export async function socketOwnerUid(clientPort: number, serverPort: number): Promise<number | 'unsupported' | undefined> {
    let read = false;
    for (const table of PROC_TCP_TABLES) {
        let text: string;
        try {
            text = await readFile(table, TEXT_ENCODING);
        } catch {
            continue;
        }
        read = true;
        const uid = findSocketUid(text, clientPort, serverPort);
        if (uid !== undefined) {
            return uid;
        }
    }
    return read ? undefined : 'unsupported';
}

/** Linux 임시 포트 구간 파일 내용. 없으면 undefined. */
export async function ephemeralPortRange(): Promise<string | undefined> {
    try {
        return await readFile(EPHEMERAL_RANGE_FILE, TEXT_ENCODING);
    } catch {
        return undefined;
    }
}

/** 원격 포트로 들어오는 포트 전달을 만들고, 로컬 확장이 연결할 주소를 돌려준다. */
export async function externalUri(port: number): Promise<string> {
    return (await vscode.env.asExternalUri(vscode.Uri.parse(`http://${LOOPBACK}:${port}`))).toString(true);
}

/** 원격에 기록한 중계 포트. 원격 확장 저장소(같은 원격 서버의 모든 창이 같이 씀)에 둔다. */
export async function readRecordedPort(storageDir: string): Promise<number | undefined> {
    try {
        const value = JSON.parse(await readFile(path.join(storageDir, RECORD_FILE), TEXT_ENCODING)) as { port?: unknown };
        return typeof value.port === 'number' && Number.isInteger(value.port) ? value.port : undefined;
    } catch {
        return undefined;
    }
}

export async function writeRecordedPort(storageDir: string, port: number): Promise<void> {
    await mkdir(storageDir, { recursive: true });
    await writeFile(path.join(storageDir, RECORD_FILE), `${JSON.stringify({ port }, undefined, 4)}\n`, TEXT_ENCODING);
}

export async function removeRecordedPort(storageDir: string): Promise<void> {
    await rm(path.join(storageDir, RECORD_FILE), { force: true });
}
