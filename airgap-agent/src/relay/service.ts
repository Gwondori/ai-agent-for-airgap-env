/**
 * 인터넷 중계(로컬 쪽) 순수 함수. Remote-SSH 프록시 설정 값 다루기, 원격 응답 확인, 확장을 지울 때의 설정 정리를 맡는다.
 */

import * as path from 'node:path';

import type { RelayEvent, RelayEvents, RelayInternet, RelayPrepareResult, RelayProxyState, RelayRemoteStatus, RelayStartResult } from 'airgap-agent-common/relay';
import { DEFAULT_RELAY_PORTS, isRelayAllowed, normalizeHost, parseRelayRules } from 'airgap-agent-common/relay-service';
import { applyEdits, modify, parse } from 'jsonc-parser';
import type { JSONPath, ParseError } from 'jsonc-parser';

import type { RelayBlocked, RelayCleanupEntry, RelayCleanupRecord, RelayConfigState, RelayEndpoint, RelayHostRecord, RelayHosts } from './model';

const AUTHORITY_SEPARATOR = '+';
const SSH_REMOTE_KIND = 'ssh-remote';
const HEX_TEXT = /^[0-9a-f]+$/i;
const HEX_RADIX = 16;
/** Remote-SSH 프록시 설정. 이 확장은 사용자 설정의 호스트별 값만 쓴다. */
export const SSH_SECTION = 'remote.SSH';
export const SSH_HTTP_PROXY_KEY = 'httpProxy';
export const SSH_HTTPS_PROXY_KEY = 'httpsProxy';
export const SSH_HTTP_PROXY_SETTING = `${SSH_SECTION}.${SSH_HTTP_PROXY_KEY}`;
export const SSH_HTTPS_PROXY_SETTING = `${SSH_SECTION}.${SSH_HTTPS_PROXY_KEY}`;
/** Remote-SSH 프록시 설정에서 모든 호스트에 쓰는 키. */
export const ALL_HOSTS_KEY = '*';
const LOOPBACK = '127.0.0.1';
const LOCALHOST = 'localhost';
const MAX_PORT = 65535;
const PROXY_STATES: readonly RelayProxyState[] = ['serving', 'standby', 'conflict', 'stopped'];
const INTERNET_STATES: readonly RelayInternet[] = ['direct', 'blocked', 'proxy', 'unknown'];
/** 닿지 못한 도메인을 알릴 때 이름을 늘어놓는 수. 나머지는 수만 적는다. */
const NOTICE_NAMES = 3;
/** 확장 저장소 폴더의 부모 이름(`<사용자 데이터>/User/globalStorage`). */
const GLOBAL_STORAGE_FOLDER = 'globalStorage';
/** 확장 설치 폴더 이름에서 ID 뒤에 오는 버전의 첫 글자. */
const VERSION_START = /^\d/;
/** 설정 파일을 고칠 때 쓰는 서식. 지우기만 하므로 들여쓰기는 쓰이지 않는다. */
const SETTINGS_TAB_SIZE = 4;
const CRLF = '\r\n';
const LF = '\n';
const JSONC_OPTIONS = { allowTrailingComma: true };

/**
 * 늘 중계하는 도메인. Claude Code·Codex 가 로그인, 대화, 커넥터(MCP), 기본 플러그인 내려받기에 쓰는 곳이다(2026-12-21·23 원격 시험에서 확인).
 * 사용 기록 전송(Claude CLI 의 datadoghq.com 등)과 VS Code 자체 통신은 넣지 않는다. 사용자는 설정 airgapAgent.relay.additionalDomains 로 더한다.
 * 설정의 기본값으로 두지 않는 이유: 사용자가 항목 하나를 더하면 VS Code 가 기본값 전체를 사용자 설정으로 복사해, 이 목록이 바뀌어도 반영되지 않는다.
 */
export const BUILT_IN_RELAY_DOMAINS: readonly string[] = [
    'api.anthropic.com',
    'claude.ai',
    'platform.claude.com',
    'console.anthropic.com',
    'downloads.claude.ai',
    'mcp-proxy.anthropic.com',
    'chatgpt.com',
    'ab.chatgpt.com',
    'auth.openai.com',
    'api.openai.com',
    'chat.openai.com',
    '*.oaiusercontent.com',
];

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

/**
 * 기록과 Remote-SSH 설정(http·https)을 견준다. 설정이 둘 다 없으면 꺼진 것으로 본다(직접 지웠거나, 확장을 지울 때 정리됐다가 다시 깔았음).
 * 다른 값이 있으면 사용자가 바꾼 것으로 본다.
 */
export function relayConfigState(record: RelayHostRecord | undefined, httpProxy: unknown, httpsProxy: unknown, key: string): RelayConfigState {
    if (!record) {
        return 'off';
    }
    const http = effectiveHostProxy(httpProxy, key);
    const https = effectiveHostProxy(httpsProxy, key);
    if (http === undefined && https === undefined) {
        return 'off';
    }
    const url = relayProxyUrl(record.port);
    return http === url && https === url ? 'on' : 'overridden';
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

/** 기본 목록 뒤에 사용자가 더한 도메인을 붙인다. 문자열이 아닌 항목은 빼고, 대소문자·앞뒤 공백만 다른 항목은 처음 것만 둔다. */
export function mergeRelayDomains(builtIn: readonly string[], added: readonly unknown[]): string[] {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const item of [...builtIn, ...added]) {
        if (typeof item !== 'string') {
            continue;
        }
        const key = notificationKey(item);
        if (key !== '' && !seen.has(key)) {
            seen.add(key);
            merged.push(item.trim());
        }
    }
    return merged;
}

/**
 * 닿지 못한 목적지. 이름은 기본 포트면 호스트만, 아니면 `호스트:포트` 로 허용 목록에 그대로 쓸 수 있는 꼴이다. IPv6 주소는 대괄호로 묶는다.
 * 그 이름을 규칙으로 읽어 목적지와 맞을 때만 relayable 이다.
 */
export function blockedTarget(host: string, port: number): RelayBlocked {
    const name = normalizeHost(host);
    const shown = name.includes(':') ? `[${name}]` : name;
    const domain = DEFAULT_RELAY_PORTS.includes(port) ? shown : `${shown}:${port}`;
    const { rules } = parseRelayRules([domain]);
    return { host, port, domain, relayable: isRelayAllowed(host, port, rules) };
}

/** 닿지 못한 목적지 목록에 하나를 더한다. 이미 있으면 같은 목록을 돌려준다. max 를 넘으면 오래된 것부터 버린다. */
export function withBlocked(list: RelayBlocked[], item: RelayBlocked, max: number): RelayBlocked[] {
    if (list.some((entry) => entry.domain === item.domain)) {
        return list;
    }
    return [...list, item].slice(-max);
}

/** 원격에서 직접 연결하지 못한 도메인을 한 번에 알리는 문구. */
export function blockedNotice(domains: readonly string[], where: string): string {
    if (domains.length === 1) {
        return `${domains[0]} could not be reached from ${where}. It is not on the relay list, so the remote host tried to connect to it directly.`;
    }
    const names = domains.slice(0, NOTICE_NAMES).join(', ');
    const more = domains.length > NOTICE_NAMES ? ` and ${domains.length - NOTICE_NAMES} more` : '';
    return `${domains.length} domains could not be reached from ${where}: ${names}${more}. They are not on the relay list, so the remote host tried to connect to them directly.`;
}

/**
 * 확장 저장소 폴더(`globalStorageUri`)에서 VS Code 사용자 설정 폴더를 얻는다. 로컬 확장 호스트의 저장소는 프로필과 관계없이
 * 기본 프로필의 `<사용자 데이터>/User/globalStorage/<확장 ID>` 다(VS Code 1.151). 그 꼴이 아니면 undefined.
 */
export function userDirFromGlobalStorage(storageDir: string): string | undefined {
    const parent = path.dirname(storageDir);
    return path.basename(parent) === GLOBAL_STORAGE_FOLDER ? path.dirname(parent) : undefined;
}

function isCleanupEntry(value: unknown): value is RelayCleanupEntry {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    return [entry.userDir, entry.host, entry.url].every((item) => typeof item === 'string' && item !== '');
}

function sameEntry(a: RelayCleanupEntry, b: RelayCleanupEntry): boolean {
    return a.userDir === b.userDir && a.host === b.host && a.url === b.url;
}

/** 제거 정리 기록을 읽는다. 잘못된 항목은 버린다. */
export function parseCleanupRecord(value: unknown): RelayCleanupRecord {
    const entries = typeof value === 'object' && value !== null ? (value as { entries?: unknown }).entries : undefined;
    return { entries: Array.isArray(entries) ? entries.filter(isCleanupEntry) : [] };
}

/**
 * 켠 호스트를 제거 정리 기록에 더한다. 바뀌지 않으면 undefined.
 * 끈 호스트는 빼지 않는다. 같은 설치 폴더를 쓰는 다른 프로필·다른 사용자 데이터의 창이 더한 항목을 지우지 않기 위해서다.
 * 남은 항목은 설정 값이 똑같을 때만 지우므로 해가 없다.
 */
export function withCleanupEntries(record: RelayCleanupRecord, userDir: string, hosts: RelayHosts): RelayCleanupRecord | undefined {
    const added: RelayCleanupEntry[] = [];
    for (const [host, item] of Object.entries(hosts)) {
        const entry = { userDir, host, url: relayProxyUrl(item.port) };
        if (![...record.entries, ...added].some((known) => sameEntry(known, entry))) {
            added.push(entry);
        }
    }
    return added.length > 0 ? { entries: [...record.entries, ...added] } : undefined;
}

/** 여러 기록(설치 폴더의 버전마다 하나)을 합친다. 같은 항목은 하나만 둔다. */
export function mergeCleanupEntries(records: readonly RelayCleanupRecord[]): RelayCleanupEntry[] {
    const merged: RelayCleanupEntry[] = [];
    for (const entry of records.flatMap((record) => record.entries)) {
        if (!merged.some((known) => sameEntry(known, entry))) {
            merged.push(entry);
        }
    }
    return merged;
}

/** 확장 폴더 이름이 그 확장의 한 버전인지(`<ID>-<버전>[-<플랫폼>]`). ID 로 시작하는 다른 확장(`<ID>-remote-<버전>`)은 아니다. */
export function isExtensionVersionFolder(name: string, extensionId: string): boolean {
    const prefix = `${extensionId.toLowerCase()}-`;
    const lower = name.toLowerCase();
    return lower.startsWith(prefix) && VERSION_START.test(lower.slice(prefix.length));
}

/**
 * 사용자 설정 파일 내용에서 이 확장이 쓴 Remote-SSH 프록시 항목(호스트 키와 주소가 모두 같은 것)을 지운다. 주석과 서식은 그대로 둔다.
 * 남는 호스트가 없으면 설정 자체를 지운다. 사용자가 바꾼 값과 다른 호스트는 두고, 읽을 수 없거나 바뀐 것이 없으면 undefined.
 */
export function withoutRelayProxies(text: string, entries: readonly { host: string; url: string }[]): { text: string; removed: string[] } | undefined {
    const errors: ParseError[] = [];
    const root: unknown = parse(text, errors, JSONC_OPTIONS);
    if (errors.length > 0 || typeof root !== 'object' || root === null || Array.isArray(root)) {
        return undefined;
    }
    const options = { formattingOptions: { insertSpaces: true, tabSize: SETTINGS_TAB_SIZE, eol: text.includes(CRLF) ? CRLF : LF } };
    let result = text;
    const removed: string[] = [];
    for (const setting of [SSH_HTTP_PROXY_SETTING, SSH_HTTPS_PROXY_SETTING]) {
        const value: unknown = (parse(result, [], JSONC_OPTIONS) as Record<string, unknown>)[setting];
        if (!isStringMap(value)) {
            continue;
        }
        const hosts = Object.keys(value).filter((host) => entries.some((entry) => entry.host === host && entry.url === value[host]));
        if (hosts.length === 0) {
            continue;
        }
        const targets: JSONPath[] = hosts.length === Object.keys(value).length ? [[setting]] : hosts.map((host) => [setting, host]);
        for (const target of targets) {
            result = applyEdits(result, modify(result, target, undefined, options));
        }
        removed.push(...hosts.map((host) => `${setting} (${host})`));
    }
    return removed.length > 0 ? { text: result, removed } : undefined;
}
