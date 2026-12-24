/**
 * Pure functions the local extension and the remote extension share for the internet relay. Handles relay list decisions and tunnel control messages.
 * Does not depend on vscode or node I/O.
 */

import type { RelayAccepted, RelayBye, RelayFrame, RelayFrameKind, RelayHello, RelayOpen, RelayOpened, RelayReady, RelayTarget } from './model';
import { RELAY_FRAME_HEADER_BYTES, RELAY_MAX_FRAME_BYTES, RELAY_MAX_LINE_BYTES } from './model';

/** Ports allowed by a rule that gives no port (HTTPS, HTTP). */
export const DEFAULT_RELAY_PORTS: readonly number[] = [443, 80];
const WILDCARD_PREFIX = '*.';
const MAX_PORT = 65535;
const NEWLINE = 0x0a;
/** Characters allowed in a host name (including IPv4). International domains are written in punycode. */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** Trailing `:port`. */
const PORT_SUFFIX = /^(.*):(\d{1,5})$/;
/** IPv6 in brackets, and the port. */
const BRACKETED = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/;
const IPV6 = /^[0-9a-f:.]+$/;

/**
 * One relay list rule.
 * - `example.com`: that host only.
 * - `*.example.com`: every host below it (not example.com itself).
 * - With a trailing `:port`, only that port; without it, DEFAULT_RELAY_PORTS.
 */
export interface RelayRule {
    host: string;
    subdomains: boolean;
    ports: readonly number[];
}

/** Converts a host name to a form for comparison. Lowercase, with the trailing dot and IPv6 brackets removed. */
export function normalizeHost(host: string): string {
    let value = host.trim().toLowerCase();
    if (value.startsWith('[') && value.endsWith(']')) {
        value = value.slice(1, -1);
    }
    return value.endsWith('.') ? value.slice(0, -1) : value;
}

function parsePort(text: string | undefined): number | undefined {
    if (text === undefined) {
        return undefined;
    }
    const port = Number.parseInt(text, 10);
    return port >= 1 && port <= MAX_PORT ? port : undefined;
}

function isHostName(host: string): boolean {
    return HOST_NAME.test(host) || (host.includes(':') && IPV6.test(host));
}

/** Reads one rule string. undefined if it cannot be read. */
export function parseRelayRule(text: string): RelayRule | undefined {
    let value = text.trim().toLowerCase();
    let portText: string | undefined;
    const bracketed = BRACKETED.exec(value);
    if (bracketed) {
        value = bracketed[1];
        portText = bracketed[2];
    } else {
        const suffix = PORT_SUFFIX.exec(value);
        // With two or more colons, it is treated as IPv6 without brackets and the port is not split off.
        if (suffix && !suffix[1].includes(':')) {
            value = suffix[1];
            portText = suffix[2];
        }
    }
    const port = parsePort(portText);
    if (portText !== undefined && port === undefined) {
        return undefined;
    }
    const subdomains = value.startsWith(WILDCARD_PREFIX);
    const host = normalizeHost(subdomains ? value.slice(WILDCARD_PREFIX.length) : value);
    if (!isHostName(host)) {
        return undefined;
    }
    return { host, subdomains, ports: port === undefined ? DEFAULT_RELAY_PORTS : [port] };
}

/** Reads a list of rule strings. Strings that cannot be read are collected in invalid. */
export function parseRelayRules(texts: readonly unknown[]): { rules: RelayRule[]; invalid: string[] } {
    const rules: RelayRule[] = [];
    const invalid: string[] = [];
    for (const text of texts) {
        const rule = typeof text === 'string' ? parseRelayRule(text) : undefined;
        if (rule) {
            rules.push(rule);
        } else {
            invalid.push(String(text));
        }
    }
    return { rules, invalid };
}

/** true if the destination matches one of the rules. */
export function isRelayAllowed(host: string, port: number, rules: readonly RelayRule[]): boolean {
    const target = normalizeHost(host);
    return rules.some((rule) => {
        if (!rule.ports.includes(port)) {
            return false;
        }
        return rule.subdomains ? target.endsWith(`.${rule.host}`) : target === rule.host;
    });
}

/**
 * Destinations to try connecting to directly from the remote host. Picks up to max non-wildcard rules from the front, using the first port of each rule.
 * If none of these destinations can be reached directly, that remote host is treated as a place that needs the relay.
 */
export function relayProbeTargets(rules: readonly RelayRule[], max: number): RelayTarget[] {
    const targets: RelayTarget[] = [];
    for (const rule of rules) {
        if (targets.length >= max) {
            break;
        }
        if (!rule.subdomains && !targets.some((target) => target.host === rule.host)) {
            targets.push({ host: rule.host, port: rule.ports[0] });
        }
    }
    return targets;
}

/** Builds one control message line. */
export function encodeRelayMessage(message: RelayHello | RelayReady | RelayOpen | RelayAccepted | RelayOpened | RelayBye): string {
    return `${JSON.stringify(message)}\n`;
}

/**
 * Takes the first line off the received bytes. undefined if the line is not finished yet.
 * tooLong if the line exceeds RELAY_MAX_LINE_BYTES. rest is the bytes already received after the line, passed as is to the next stage.
 */
export function takeRelayLine(buffer: Uint8Array): { line: string; rest: Uint8Array } | 'tooLong' | undefined {
    const end = buffer.indexOf(NEWLINE);
    if (end === -1) {
        return buffer.length > RELAY_MAX_LINE_BYTES ? 'tooLong' : undefined;
    }
    if (end > RELAY_MAX_LINE_BYTES) {
        return 'tooLong';
    }
    return { line: new TextDecoder().decode(buffer.subarray(0, end)), rest: buffer.subarray(end + 1) };
}

function parseObject(line: string): Record<string, unknown> | undefined {
    try {
        const value: unknown = JSON.parse(line);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

export function parseRelayHello(line: string): RelayHello | undefined {
    const value = parseObject(line);
    return value && typeof value.hello === 'number' && typeof value.token === 'string' ? { hello: value.hello, token: value.token } : undefined;
}

export function parseRelayReady(line: string): boolean {
    return parseObject(line)?.ready === true;
}

export function parseRelayOpen(line: string): RelayOpen | undefined {
    const open = parseObject(line)?.open;
    if (typeof open !== 'object' || open === null) {
        return undefined;
    }
    const { host, port } = open as Record<string, unknown>;
    return typeof host === 'string' && typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= MAX_PORT ? { open: { host, port } } : undefined;
}

export function parseRelayOpened(line: string): RelayOpened | undefined {
    const value = parseObject(line);
    if (!value || typeof value.opened !== 'boolean') {
        return undefined;
    }
    return typeof value.error === 'string' ? { opened: value.opened, error: value.error } : { opened: value.opened };
}

export function parseRelayAccepted(line: string): boolean {
    return parseObject(line)?.accepted === true;
}

export function parseRelayBye(line: string): boolean {
    return parseObject(line)?.bye === true;
}

const FRAME_CODES: Record<RelayFrameKind, number> = { data: 0, end: 1, reset: 2 };
const FRAME_KINDS: readonly RelayFrameKind[] = ['data', 'end', 'reset'];

/** Builds a frame header (1 byte kind, 4 bytes length big-endian). For anything other than data, length must be 0. */
export function encodeRelayFrameHeader(kind: RelayFrameKind, length: number): Uint8Array {
    const header = new Uint8Array(RELAY_FRAME_HEADER_BYTES);
    const view = new DataView(header.buffer);
    view.setUint8(0, FRAME_CODES[kind]);
    view.setUint32(1, kind === 'data' ? length : 0);
    return header;
}

/**
 * Splits received bytes into data frames. A frame may arrive in several pieces, and one piece may contain several frames.
 * On an unknown kind, an excessive length, or an end or reset with content, it returns invalid and the rest is not used afterwards.
 */
export class RelayFrameDecoder {
    private buffer: Uint8Array = new Uint8Array(0);
    private broken = false;

    push(chunk: Uint8Array): RelayFrame[] | 'invalid' {
        if (this.broken) {
            return 'invalid';
        }
        this.buffer = this.buffer.length === 0 ? chunk : concatBytes(this.buffer, chunk);
        const frames: RelayFrame[] = [];
        let offset = 0;
        while (this.buffer.length - offset >= RELAY_FRAME_HEADER_BYTES) {
            const view = new DataView(this.buffer.buffer, this.buffer.byteOffset + offset, RELAY_FRAME_HEADER_BYTES);
            const kind = FRAME_KINDS[view.getUint8(0)];
            const length = view.getUint32(1);
            if (kind === undefined || length > RELAY_MAX_FRAME_BYTES || (kind !== 'data' && length !== 0)) {
                this.broken = true;
                this.buffer = new Uint8Array(0);
                return 'invalid';
            }
            const end = offset + RELAY_FRAME_HEADER_BYTES + length;
            if (this.buffer.length < end) {
                break;
            }
            frames.push(kind === 'data' ? { kind, payload: this.buffer.subarray(offset + RELAY_FRAME_HEADER_BYTES, end) } : { kind });
            offset = end;
        }
        // Copy the remaining piece, so the next piece does not overwrite the bytes the returned payload points to.
        this.buffer = offset === 0 ? this.buffer : this.buffer.slice(offset);
        return frames;
    }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
    const joined = new Uint8Array(a.length + b.length);
    joined.set(a, 0);
    joined.set(b, a.length);
    return joined;
}
