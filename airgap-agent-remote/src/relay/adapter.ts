/**
 * Remote relay I/O. Handles socket reading and piping, /proc reading, port checks, port forwarding, the remote record file, and direct connection checks.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';

import * as vscode from 'vscode';

import { connectDirect } from 'airgap-agent-common/relay-socket';

import type { RelayRecord } from './service';
import { findSocketUid, parseRelayRecord, STATUS_AGENT, STATUS_PATH } from './service';

export { bridge, bridgeFramed, connectDirect, readHead, readLine } from 'airgap-agent-common/relay-socket';
export { listProcesses } from '../core/process/adapter';

const LOOPBACK = '127.0.0.1';
const PROC_TCP_TABLES = ['/proc/net/tcp', '/proc/net/tcp6'];
const EPHEMERAL_RANGE_FILE = '/proc/sys/net/ipv4/ip_local_port_range';
const RECORD_FILE = 'relay.json';
const TEXT_ENCODING = 'utf8';
const ADDRESS_IN_USE = 'EADDRINUSE';
/** Maximum size of a status check response to read. */
const STATUS_MAX_BYTES = 4096;

/** Opens a loopback server. `inUse` if someone else already uses the port. */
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

/** True if the loopback port can be opened now. */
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

/** Port of the opened server. */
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

/** True if the port is used by this extension's proxy of the same user. False if it is another program or another user. */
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
 * uid of the side that opened the loopback connection. Found through /proc/net/tcp (and tcp6) on Linux.
 * `unsupported` on an OS where the table cannot be read; undefined if the table was read but there is no such connection.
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

/** Content of the Linux ephemeral port range file. undefined if missing. */
export async function ephemeralPortRange(): Promise<string | undefined> {
    try {
        return await readFile(EPHEMERAL_RANGE_FILE, TEXT_ENCODING);
    } catch {
        return undefined;
    }
}

/** Creates port forwarding for the remote port and returns the address the local extension connects to. */
export async function externalUri(port: number): Promise<string> {
    return (await vscode.env.asExternalUri(vscode.Uri.parse(`http://${LOOPBACK}:${port}`))).toString(true);
}

/** Relay record in the remote extension storage (shared by all windows of the same remote server). Empty record if missing or unreadable. */
export async function readRecord(storageDir: string): Promise<RelayRecord> {
    try {
        return parseRelayRecord(await readFile(path.join(storageDir, RECORD_FILE), TEXT_ENCODING));
    } catch {
        return parseRelayRecord(undefined);
    }
}

/** Writes the relay record. Deletes the file if both values are missing. */
export async function writeRecord(storageDir: string, record: RelayRecord): Promise<void> {
    const file = path.join(storageDir, RECORD_FILE);
    if (record.port === undefined && record.off === undefined) {
        await rm(file, { force: true });
        return;
    }
    await mkdir(storageDir, { recursive: true });
    await writeFile(file, `${JSON.stringify(record, undefined, 4)}\n`, TEXT_ENCODING);
}

/** True if a direct TCP connection from the remote host to the destination succeeds. Closes it right away on success. */
export async function canConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
    try {
        const socket = await connectDirect(host, port, timeoutMs);
        socket.destroy();
        return true;
    } catch {
        return false;
    }
}
