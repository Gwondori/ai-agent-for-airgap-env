/**
 * Pure functions for the internet relay (local side). Handles Remote-SSH proxy setting values, checking remote responses, and cleaning up settings when the extension is removed.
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
/** Remote-SSH proxy setting. This extension writes only the per-host values in the user settings. */
export const SSH_SECTION = 'remote.SSH';
export const SSH_HTTP_PROXY_KEY = 'httpProxy';
export const SSH_HTTPS_PROXY_KEY = 'httpsProxy';
export const SSH_HTTP_PROXY_SETTING = `${SSH_SECTION}.${SSH_HTTP_PROXY_KEY}`;
export const SSH_HTTPS_PROXY_SETTING = `${SSH_SECTION}.${SSH_HTTPS_PROXY_KEY}`;
/** The key in the Remote-SSH proxy setting that applies to all hosts. */
export const ALL_HOSTS_KEY = '*';
const LOOPBACK = '127.0.0.1';
const LOCALHOST = 'localhost';
const MAX_PORT = 65535;
const PROXY_STATES: readonly RelayProxyState[] = ['serving', 'standby', 'conflict', 'stopped'];
const INTERNET_STATES: readonly RelayInternet[] = ['direct', 'blocked', 'proxy', 'unknown'];
/** Number of names listed when reporting unreachable domains. Only the count is given for the rest. */
const NOTICE_NAMES = 3;
/** Parent folder name of the extension storage folder (`<user data>/User/globalStorage`). */
const GLOBAL_STORAGE_FOLDER = 'globalStorage';
/** First character of the version that follows the ID in an extension install folder name. */
const VERSION_START = /^\d/;
/** Format used when editing the settings file. Entries are only removed, so the indentation is not used. */
const SETTINGS_TAB_SIZE = 4;
const CRLF = '\r\n';
const LF = '\n';
const JSONC_OPTIONS = { allowTrailingComma: true };

/**
 * Domains that are always relayed. Claude Code and Codex use them for login, conversations, connectors (MCP), and downloading default plugins (confirmed in the remote tests of 2026-12-21 and 2026-12-23).
 * Usage reporting (datadoghq.com of the Claude CLI, for example) and VS Code's own traffic are not included. Users add domains with the setting airgapAgent.relay.additionalDomains.
 * Why this is not the default value of the setting: when a user adds one entry, VS Code copies the whole default value into the user settings, so later changes to this list would not take effect.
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
 * Key of the Remote-SSH proxy setting for a remote authority. Remote-SSH looks it up by the hostName of the connection target.
 * `ssh-remote+my-host` gives `my-host`, and hex-encoded JSON (`{"hostName":...}`) gives its hostName. undefined when the window is not a Remote-SSH window.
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
            // A plain host name that happens to look like hex.
        }
    }
    return name;
}

/** Proxy address to give to the remote server. */
export function relayProxyUrl(port: number): string {
    return `http://${LOOPBACK}:${port}`;
}

function isStringMap(value: unknown): value is Record<string, string> {
    return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === 'string');
}

/** Proxy value Remote-SSH uses for the host. For an object, the host key is used, else the `*` key. A string applies to all hosts. */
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
 * Setting value with the proxy address written for the host. A string value that applied to all hosts is moved to the `*` key so other hosts keep using it as is.
 * undefined when the value cannot be read (it is not overwritten).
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

/** Setting value with the address (url) this extension wrote for the host removed. Other values are left unchanged. undefined when empty (the setting is removed). */
export function withoutHostProxy(current: unknown, key: string, url: string): { changed: boolean; value: Record<string, string> | undefined } {
    if (!isStringMap(current) || current[key] !== url) {
        return { changed: false, value: isStringMap(current) ? current : undefined };
    }
    const rest = Object.fromEntries(Object.entries(current).filter(([name]) => name !== key));
    return { changed: true, value: Object.keys(rest).length > 0 ? rest : undefined };
}

/**
 * Compares the record with the Remote-SSH setting (http and https). When both settings are missing, the relay counts as off (the user removed them, or they were cleaned up when the extension was removed and then installed again).
 * If a different value exists, the user is considered to have changed it.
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

/** Reads the record kept in globalState. Invalid entries are dropped. */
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

/** Reads the tunnel entrance address. localhost is changed to the IPv4 loopback (port forwarding accepts on 127.0.0.1). */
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
 * True when the request to reopen the setup page (left when the remote server is restarted for the relay) is for this host and was left within maxAgeMs.
 * Restarting reloads the window, which closes the open setup page. This is used to show the result after reconnecting.
 */
export function isSetupReopenRequest(value: unknown, host: string, now: number, maxAgeMs: number): boolean {
    const item = record(value);
    return item !== undefined && item.host === host && typeof item.at === 'number' && now >= item.at && now - item.at < maxAgeMs;
}

/** Key used to avoid reporting the same thing again (host, lowercase). */
export function notificationKey(host: string): string {
    return host.trim().toLowerCase();
}

/** Appends the domains the user added after the built-in list. Non-string entries are dropped, and entries that differ only in case or surrounding whitespace keep only the first. */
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
 * An unreachable destination. The name is the host alone for the default port, otherwise `host:port`, in a form that can be used as is in the relay list. IPv6 addresses are wrapped in brackets.
 * It is relayable only when that name, read as a rule, matches the destination.
 */
export function blockedTarget(host: string, port: number): RelayBlocked {
    const name = normalizeHost(host);
    const shown = name.includes(':') ? `[${name}]` : name;
    const domain = DEFAULT_RELAY_PORTS.includes(port) ? shown : `${shown}:${port}`;
    const { rules } = parseRelayRules([domain]);
    return { host, port, domain, relayable: isRelayAllowed(host, port, rules) };
}

/** Adds one destination to the unreachable destination list. If it is already there, the same list is returned. Past max, the oldest are dropped. */
export function withBlocked(list: RelayBlocked[], item: RelayBlocked, max: number): RelayBlocked[] {
    if (list.some((entry) => entry.domain === item.domain)) {
        return list;
    }
    return [...list, item].slice(-max);
}

/** Message that reports, in one go, domains the remote host could not connect to directly. */
export function blockedNotice(domains: readonly string[], where: string): string {
    if (domains.length === 1) {
        return `${domains[0]} could not be reached from ${where}. It is not on the relay list, so the remote host tried to connect to it directly.`;
    }
    const names = domains.slice(0, NOTICE_NAMES).join(', ');
    const more = domains.length > NOTICE_NAMES ? ` and ${domains.length - NOTICE_NAMES} more` : '';
    return `${domains.length} domains could not be reached from ${where}: ${names}${more}. They are not on the relay list, so the remote host tried to connect to them directly.`;
}

/**
 * Gets the VS Code user settings folder from the extension storage folder (`globalStorageUri`). The storage of the local extension host is
 * `<user data>/User/globalStorage/<extension ID>` of the default profile regardless of the profile (VS Code 1.151). undefined if it is not of that form.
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

/** Reads the cleanup record. Invalid entries are dropped. */
export function parseCleanupRecord(value: unknown): RelayCleanupRecord {
    const entries = typeof value === 'object' && value !== null ? (value as { entries?: unknown }).entries : undefined;
    return { entries: Array.isArray(entries) ? entries.filter(isCleanupEntry) : [] };
}

/**
 * Adds the turned-on host to the cleanup record. undefined when nothing changes.
 * Turned-off hosts are not removed, so that entries added by windows of other profiles or other user data folders that use the same install folder are not deleted.
 * The remaining entries are removed only when the setting value is identical, so they do no harm.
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

/** Merges several records (one per version in the install folder). Identical entries are kept once. */
export function mergeCleanupEntries(records: readonly RelayCleanupRecord[]): RelayCleanupEntry[] {
    const merged: RelayCleanupEntry[] = [];
    for (const entry of records.flatMap((record) => record.entries)) {
        if (!merged.some((known) => sameEntry(known, entry))) {
            merged.push(entry);
        }
    }
    return merged;
}

/** Whether an extension folder name is a version of that extension (`<ID>-<version>[-<platform>]`). Not another extension whose name starts with the ID (`<ID>-remote-<version>`). */
export function isExtensionVersionFolder(name: string, extensionId: string): boolean {
    const prefix = `${extensionId.toLowerCase()}-`;
    const lower = name.toLowerCase();
    return lower.startsWith(prefix) && VERSION_START.test(lower.slice(prefix.length));
}

/**
 * Removes from the contents of a user settings file the Remote-SSH proxy entries this extension wrote (those whose host key and address both match). Comments and formatting are kept.
 * If no hosts remain, the setting itself is removed. Values the user changed and other hosts are left, and undefined is returned when the file cannot be read or nothing changes.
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
