/**
 * 원격 프록시의 순수 함수. 프록시 요청 첫머리 해석, 서버 환경변수의 프록시 포트, 접속한 사용자 확인, 고정 포트 후보를 다룬다.
 */

import { normalizeHost } from 'airgap-agent-common/relay-service';

/** 이 확장의 프록시인지 확인할 때 쓰는 경로. 프록시에 직접(origin-form) 보내는 요청이다. */
export const STATUS_PATH = '/.airgap-agent/status';
/** 상태 응답의 agent 값. */
export const STATUS_AGENT = 'airgap-agent';
const HTTP_DEFAULT_PORT = 80;
const MAX_PORT = 65535;
const HEADER_SEPARATOR = ':';
const LINE_BREAK = '\r\n';
/**
 * 프록시 요청에서 빼는 머리글(소문자). 목적지로 넘기지 않거나 다시 쓴다.
 * Host 는 요청 주소의 값으로 바꾸고(RFC 9112 3.2.2), 연결 하나에 요청 하나만 보내도록 Connection 을 다시 쓴다.
 */
const DROPPED_HEADERS = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'host']);
const CLOSE_HEADER = 'Connection: close';
/** 프록시 URL 중 이 확장이 쓰는 꼴: http://127.0.0.1:<포트>, 끝의 / 는 있어도 된다. */
const LOCAL_PROXY_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i;
/** 프록시 환경변수. 앞의 것이 우선한다. 도구 대부분이 소문자를 먼저 본다. */
const PROXY_ENV_NAMES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];
/** /proc/net/tcp 의 IPv4 루프백 주소(127.0.0.1, 리틀엔디언 16진수). */
const LOOPBACK_V4 = '0100007F';
/** /proc/net/tcp6 의 IPv4 대응 루프백 주소(::ffff:127.0.0.1). */
const LOOPBACK_MAPPED_V6 = '0000000000000000FFFF00000100007F';
const LOCAL_ADDRESS_FIELD = 1;
const REMOTE_ADDRESS_FIELD = 2;
const UID_FIELD = 7;
const HEX_RADIX = 16;
const PORT_HEX_WIDTH = 4;
/** 고정 포트를 고르는 구간. Linux 기본 임시 포트 구간(32768~60999)과 겹치지 않는다. */
const PORT_BAND_START = 20000;
const PORT_BAND_SIZE = 10000;

/**
 * 프록시가 받은 요청의 첫머리를 해석한 결과.
 * - connect: `CONNECT host:port`. 목적지와 바이트를 그대로 주고받는다.
 * - forward: `GET http://host/path` 같은 일반 HTTP 프록시 요청. head 는 목적지에 보낼 첫머리다(경로만 남기고 연결 하나에 요청 하나).
 * - status: 이 확장의 프록시인지 묻는 요청.
 * - invalid: 처리할 수 없는 요청.
 */
export type ProxyRequest =
    | { kind: 'connect'; host: string; port: number }
    | { kind: 'forward'; host: string; port: number; head: string }
    | { kind: 'status' }
    | { kind: 'invalid'; reason: string };

function parsePort(text: string): number | undefined {
    if (!/^\d{1,5}$/.test(text)) {
        return undefined;
    }
    const port = Number.parseInt(text, 10);
    return port >= 1 && port <= MAX_PORT ? port : undefined;
}

/** `host:port` 나 `[v6]:port` 를 나눈다. 포트가 없으면 defaultPort. */
export function splitHostPort(authority: string, defaultPort: number | undefined): { host: string; port: number } | undefined {
    let host: string;
    let portText: string | undefined;
    if (authority.startsWith('[')) {
        const close = authority.indexOf(']');
        if (close === -1) {
            return undefined;
        }
        host = authority.slice(1, close);
        const after = authority.slice(close + 1);
        if (after !== '' && !after.startsWith(HEADER_SEPARATOR)) {
            return undefined;
        }
        portText = after === '' ? undefined : after.slice(1);
    } else {
        const colon = authority.lastIndexOf(HEADER_SEPARATOR);
        host = colon === -1 ? authority : authority.slice(0, colon);
        portText = colon === -1 ? undefined : authority.slice(colon + 1);
    }
    const port = portText === undefined ? defaultPort : parsePort(portText);
    const name = normalizeHost(host);
    return port === undefined || name === '' || /[\s/@]/.test(name) ? undefined : { host: name, port };
}

/** 요청 첫머리(빈 줄 앞까지)를 해석한다. */
export function parseProxyHead(head: string): ProxyRequest {
    const lines = head.split(LINE_BREAK);
    const parts = lines[0].split(' ');
    if (parts.length !== 3 || !parts[2].startsWith('HTTP/1.')) {
        return { kind: 'invalid', reason: 'not an HTTP/1 request' };
    }
    const [method, target, version] = parts;
    if (method === 'CONNECT') {
        const destination = splitHostPort(target, undefined);
        return destination ? { kind: 'connect', ...destination } : { kind: 'invalid', reason: `bad CONNECT target ${target}` };
    }
    if (target === STATUS_PATH && method === 'GET') {
        return { kind: 'status' };
    }
    let url: URL;
    try {
        url = new URL(target);
    } catch {
        return { kind: 'invalid', reason: `not a proxy request: ${method} ${target}` };
    }
    if (url.protocol !== 'http:') {
        return { kind: 'invalid', reason: `unsupported scheme ${url.protocol}` };
    }
    const destination = splitHostPort(url.host, HTTP_DEFAULT_PORT);
    if (!destination) {
        return { kind: 'invalid', reason: `bad target ${target}` };
    }
    const headers = lines.slice(1).filter((line) => line !== '' && !DROPPED_HEADERS.has(line.slice(0, line.indexOf(HEADER_SEPARATOR)).trim().toLowerCase()));
    headers.unshift(`Host: ${url.host}`);
    const requestLine = `${method} ${url.pathname}${url.search} ${version}`;
    return { kind: 'forward', ...destination, head: [requestLine, ...headers, CLOSE_HEADER, '', ''].join(LINE_BREAK) };
}

/** 서버 환경변수에서 프록시 값을 고른다. */
export function proxyFromEnv(env: Record<string, string | undefined>): string | undefined {
    for (const name of PROXY_ENV_NAMES) {
        const value = env[name];
        if (value) {
            return value;
        }
    }
    return undefined;
}

/** 프록시 값이 이 확장이 쓰는 꼴(`http://127.0.0.1:<포트>`)이면 그 포트. */
export function localProxyPort(value: string | undefined): number | undefined {
    const match = value ? LOCAL_PROXY_URL.exec(value.trim()) : null;
    return match ? parsePort(match[1]) : undefined;
}

function hexPort(port: number): string {
    return port.toString(HEX_RADIX).toUpperCase().padStart(PORT_HEX_WIDTH, '0');
}

/**
 * /proc/net/tcp(또는 tcp6) 내용에서 루프백 연결의 주인 uid 를 찾는다.
 * clientPort 는 접속한 쪽의 포트, serverPort 는 프록시 포트다. 찾지 못하면 undefined.
 */
export function findSocketUid(table: string, clientPort: number, serverPort: number): number | undefined {
    const local = new Set([`${LOOPBACK_V4}:${hexPort(clientPort)}`, `${LOOPBACK_MAPPED_V6}:${hexPort(clientPort)}`]);
    const remote = new Set([`${LOOPBACK_V4}:${hexPort(serverPort)}`, `${LOOPBACK_MAPPED_V6}:${hexPort(serverPort)}`]);
    for (const line of table.split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length <= UID_FIELD) {
            continue;
        }
        if (local.has(fields[LOCAL_ADDRESS_FIELD].toUpperCase()) && remote.has(fields[REMOTE_ADDRESS_FIELD].toUpperCase())) {
            const uid = Number.parseInt(fields[UID_FIELD], 10);
            return Number.isInteger(uid) ? uid : undefined;
        }
    }
    return undefined;
}

/**
 * 고정 포트 후보. 사용자(uid)마다 다른 곳에서 시작해 PORT_BAND 안을 차례로 돈다.
 * 임시 포트 구간(/proc/sys/net/ipv4/ip_local_port_range 내용)과 겹치는 포트는 뺀다. 내용을 모르면 빼지 않는다.
 */
export function portCandidates(ephemeralRange: string | undefined, uid: number, count: number): number[] {
    const bounds = ephemeralRange?.trim().split(/\s+/).map((text) => Number.parseInt(text, 10));
    const [low, high] = bounds && bounds.length === 2 && bounds.every(Number.isInteger) ? bounds : [Number.NaN, Number.NaN];
    const start = Math.abs(uid) % PORT_BAND_SIZE;
    const result: number[] = [];
    for (let step = 0; step < PORT_BAND_SIZE && result.length < count; step += 1) {
        const port = PORT_BAND_START + ((start + step) % PORT_BAND_SIZE);
        if (!(port >= low && port <= high)) {
            result.push(port);
        }
    }
    return result;
}

/** 프록시가 직접 답할 때 쓰는 짧은 HTTP 응답. 응답 뒤 연결을 닫는다. */
export function plainResponse(status: number, reason: string, body: string, contentType = 'text/plain; charset=utf-8'): string {
    const length = new TextEncoder().encode(body).length;
    return [`HTTP/1.1 ${status} ${reason}`, `Content-Type: ${contentType}`, `Content-Length: ${length}`, CLOSE_HEADER, '', body].join(LINE_BREAK);
}

/** CONNECT 를 받아들였다는 응답. */
export const CONNECT_ESTABLISHED = `HTTP/1.1 200 Connection Established${LINE_BREAK}${LINE_BREAK}`;
