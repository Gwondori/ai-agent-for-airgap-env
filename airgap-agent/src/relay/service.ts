/**
 * 인터넷 중계(로컬 쪽) 순수 함수. Remote-SSH 프록시 설정 값 다루기와 원격 응답 확인을 맡는다.
 */

import type { RelayEvent, RelayEvents, RelayInternet, RelayPrepareResult, RelayProxyState, RelayRemoteStatus, RelayStartResult } from 'airgap-agent-common/relay';

import type { RelayConfigState, RelayEndpoint, RelayHostRecord, RelayHosts } from './model';

const AUTHORITY_SEPARATOR = '+';
const SSH_REMOTE_KIND = 'ssh-remote';
const HEX_TEXT = /^[0-9a-f]+$/i;
const HEX_RADIX = 16;
/** Remote-SSH 프록시 설정에서 모든 호스트에 쓰는 키. */
export const ALL_HOSTS_KEY = '*';
const LOOPBACK = '127.0.0.1';
const LOCALHOST = 'localhost';
const MAX_PORT = 65535;
const PROXY_STATES: readonly RelayProxyState[] = ['serving', 'standby', 'conflict', 'stopped'];
const INTERNET_STATES: readonly RelayInternet[] = ['direct', 'blocked', 'proxy', 'unknown'];

/**
 * 원격 authority 에 대한 Remote-SSH 프록시 설정의 키. Remote-SSH 는 연결 대상의 hostName 으로 찾는다.
 * `ssh-remote+my-host` 는 `my-host`, 16진수 JSON(`{"hostName":...}`) 은 그 hostName 이다. Remote-SSH 창이 아니면 undefined.
 */
export function sshProxyKey(authority: string): string | undefined {
    const at = authority.indexOf(AUTHORITY_SEPARATOR);
    if (at === -1 || authority.slice(0, at) !== SSH_REMOTE_KIND) {
        return undefined;
    }
    const name = authority.slice(at + AUTHORITY_SEPARATOR.length);
    if (name === '') {
        return undefined;
    }
    if (HEX_TEXT.test(name) && name.length % 2 === 0) {
        try {
            const bytes = Uint8Array.from(name.match(/../g) ?? [], (pair) => Number.parseInt(pair, HEX_RADIX));
            const value = JSON.parse(new TextDecoder().decode(bytes)) as { hostName?: unknown };
            if (typeof value.hostName === 'string' && value.hostName !== '') {
                return value.hostName;
            }
        } catch {
            // 16진수처럼 보이는 일반 호스트 이름이다.
        }
    }
    return name;
}

/** 원격 서버에 넘길 프록시 주소. */
export function relayProxyUrl(port: number): string {
    return `http://${LOOPBACK}:${port}`;
}

function isStringMap(value: unknown): value is Record<string, string> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === 'string');
}

/** Remote-SSH 가 그 호스트에 쓸 프록시 값. 객체면 호스트 키, 없으면 `*` 키를 본다. 문자열이면 모든 호스트에 쓴다. */
export function effectiveHostProxy(current: unknown, key: string): string | undefined {
    if (typeof current === 'string') {
        return current === '' ? undefined : current;
    }
    if (isStringMap(current)) {
        return current[key] ?? current[ALL_HOSTS_KEY];
    }
    return undefined;
}

/**
 * 그 호스트에 프록시 주소를 쓴 설정 값. 모든 호스트에 쓰던 문자열 값은 `*` 키로 옮겨 다른 호스트가 그대로 쓰게 한다.
 * 읽을 수 없는 값이면 undefined(덮어쓰지 않는다).
 */
export function withHostProxy(current: unknown, key: string, url: string): Record<string, string> | undefined {
    if (current === undefined || current === null || current === '') {
        return { [key]: url };
    }
    if (typeof current === 'string') {
        return { [ALL_HOSTS_KEY]: current, [key]: url };
    }
    return isStringMap(current) ? { ...current, [key]: url } : undefined;
}

/** 그 호스트에서 이 확장이 쓴 주소(url)를 뺀 설정 값. 다른 값이면 바꾸지 않는다. 비면 undefined(설정을 지움). */
export function withoutHostProxy(current: unknown, key: string, url: string): { changed: boolean; value: Record<string, string> | undefined } {
    if (!isStringMap(current) || current[key] !== url) {
        return { changed: false, value: isStringMap(current) ? current : undefined };
    }
    const rest = Object.fromEntries(Object.entries(current).filter(([name]) => name !== key));
    return { changed: true, value: Object.keys(rest).length > 0 ? rest : undefined };
}

/** 기록과 Remote-SSH 설정(http·https)을 견준다. */
export function relayConfigState(record: RelayHostRecord | undefined, httpProxy: unknown, httpsProxy: unknown, key: string): RelayConfigState {
    if (!record) {
        return 'off';
    }
    const url = relayProxyUrl(record.port);
    return effectiveHostProxy(httpProxy, key) === url && effectiveHostProxy(httpsProxy, key) === url ? 'on' : 'overridden';
}

function isPort(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT;
}

/** globalState 에 둔 기록을 읽는다. 잘못된 항목은 버린다. */
export function parseRelayHosts(value: unknown): RelayHosts {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return {};
    }
    const hosts: RelayHosts = {};
    for (const [key, record] of Object.entries(value)) {
        const port = typeof record === 'object' && record !== null ? (record as { port?: unknown }).port : undefined;
        if (isPort(port)) {
            hosts[key] = { port };
        }
    }
    return hosts;
}

/** 터널 입구 주소를 읽는다. localhost 는 IPv4 루프백으로 바꾼다(포트 전달은 127.0.0.1 에서 받는다). */
export function parseEndpoint(uri: string): RelayEndpoint | undefined {
    let url: URL;
    try {
        url = new URL(uri);
    } catch {
        return undefined;
    }
    const port = Number.parseInt(url.port, 10);
    if (!isPort(port) || url.hostname === '') {
        return undefined;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    return { host: host === LOCALHOST ? LOOPBACK : host, port };
}

function isProxyState(value: unknown): value is RelayProxyState {
    return typeof value === 'string' && PROXY_STATES.includes(value as RelayProxyState);
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function parsePrepareResult(value: unknown): RelayPrepareResult | undefined {
    const port = record(value)?.port;
    return isPort(port) ? { port } : undefined;
}

export function parseRemoteStatus(value: unknown): RelayRemoteStatus | undefined {
    const item = record(value);
    if (!item || !isProxyState(item.proxy) || typeof item.idleConnections !== 'number') {
        return undefined;
    }
    return {
        envProxy: typeof item.envProxy === 'string' ? item.envProxy : undefined,
        envPort: isPort(item.envPort) ? item.envPort : undefined,
        recordedPort: isPort(item.recordedPort) ? item.recordedPort : undefined,
        proxy: item.proxy,
        idleConnections: item.idleConnections,
        internet: typeof item.internet === 'string' && INTERNET_STATES.includes(item.internet as RelayInternet) ? (item.internet as RelayInternet) : 'unknown',
    };
}

export function parseStartResult(value: unknown): RelayStartResult | undefined {
    const item = record(value);
    return item && typeof item.endpoint === 'string' && typeof item.token === 'string' && isProxyState(item.proxy) ? { endpoint: item.endpoint, token: item.token, proxy: item.proxy } : undefined;
}

function parseEvent(value: unknown): RelayEvent | undefined {
    const item = record(value);
    if (!item) {
        return undefined;
    }
    if ((item.kind === 'directFailed' || item.kind === 'relayFailed') && typeof item.host === 'string' && isPort(item.port) && typeof item.reason === 'string') {
        return { kind: item.kind, host: item.host, port: item.port, reason: item.reason };
    }
    return item.kind === 'proxyState' && isProxyState(item.proxy) ? { kind: 'proxyState', proxy: item.proxy } : undefined;
}

export function parseEvents(value: unknown): RelayEvents | undefined {
    const item = record(value);
    if (!item || typeof item.next !== 'number' || !Array.isArray(item.events)) {
        return undefined;
    }
    return { next: item.next, events: item.events.map(parseEvent).filter((event): event is RelayEvent => event !== undefined) };
}

/**
 * 마법사를 다시 열어 달라는 요청(중계 때문에 원격 서버를 다시 시작할 때 남긴다)이 이 호스트의 것이고 maxAgeMs 안에 남긴 것이면 true.
 * 다시 시작하면 창을 다시 로드하므로 열려 있던 마법사가 닫힌다. 다시 연결된 뒤 결과를 보여 주려고 쓴다.
 */
export function isSetupReopenRequest(value: unknown, host: string, now: number, maxAgeMs: number): boolean {
    const item = record(value);
    return item !== undefined && item.host === host && typeof item.at === 'number' && now >= item.at && now - item.at < maxAgeMs;
}

/** 같은 일을 다시 알리지 않으려고 쓰는 키(호스트, 소문자). */
export function notificationKey(host: string): string {
    return host.trim().toLowerCase();
}
