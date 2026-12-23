/**
 * 인터넷 중계에서 로컬 확장과 원격 확장이 같이 쓰는 순수 함수. 허용 목록 판단과 터널 제어 메시지를 다룬다.
 * vscode 와 node 입출력에 의존하지 않는다.
 */

import type { RelayAccepted, RelayBye, RelayFrame, RelayFrameKind, RelayHello, RelayOpen, RelayOpened, RelayReady, RelayTarget } from './model';
import { RELAY_FRAME_HEADER_BYTES, RELAY_MAX_FRAME_BYTES, RELAY_MAX_LINE_BYTES } from './model';

/** 포트를 적지 않은 규칙이 허용하는 포트(HTTPS, HTTP). */
export const DEFAULT_RELAY_PORTS: readonly number[] = [443, 80];
const WILDCARD_PREFIX = '*.';
const MAX_PORT = 65535;
const NEWLINE = 0x0a;
/** 호스트 이름에 쓸 수 있는 글자(IPv4 포함). 국제 도메인은 punycode 로 적는다. */
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
/** 끝에 붙은 `:포트`. */
const PORT_SUFFIX = /^(.*):(\d{1,5})$/;
/** 대괄호로 감싼 IPv6 와 포트. */
const BRACKETED = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/;
const IPV6 = /^[0-9a-f:.]+$/;

/**
 * 허용 목록 규칙 하나.
 * - `example.com`: 그 호스트만.
 * - `*.example.com`: 그 아래 모든 호스트(example.com 자신은 아님).
 * - 끝에 `:포트` 를 붙이면 그 포트만, 없으면 DEFAULT_RELAY_PORTS.
 */
export interface RelayRule {
    host: string;
    subdomains: boolean;
    ports: readonly number[];
}

/** 호스트 이름을 비교할 꼴로 바꾼다. 소문자, 끝의 점과 IPv6 대괄호를 뺀다. */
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

/** 규칙 글 하나를 읽는다. 읽을 수 없으면 undefined. */
export function parseRelayRule(text: string): RelayRule | undefined {
    let value = text.trim().toLowerCase();
    let portText: string | undefined;
    const bracketed = BRACKETED.exec(value);
    if (bracketed) {
        value = bracketed[1];
        portText = bracketed[2];
    } else {
        const suffix = PORT_SUFFIX.exec(value);
        // 콜론이 둘 이상이면 대괄호 없는 IPv6 로 보고 포트를 떼지 않는다.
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

/** 규칙 글 목록을 읽는다. 읽지 못한 글은 invalid 에 모은다. */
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

/** 목적지가 규칙 중 하나에 맞으면 true. */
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
 * 원격에서 직접 연결해 볼 목적지. 와일드카드가 아닌 규칙을 앞에서부터 max 개 고르고, 포트는 규칙의 첫 포트를 쓴다.
 * 이 목적지에 모두 직접 닿지 않으면 그 원격은 중계가 필요한 곳으로 본다.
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

/** 제어 메시지 한 줄을 만든다. */
export function encodeRelayMessage(message: RelayHello | RelayReady | RelayOpen | RelayAccepted | RelayOpened | RelayBye): string {
    return `${JSON.stringify(message)}\n`;
}

/**
 * 받은 바이트에서 첫 줄을 떼어 낸다. 줄이 아직 끝나지 않았으면 undefined.
 * 줄이 RELAY_MAX_LINE_BYTES 를 넘으면 tooLong. rest 는 줄 뒤에 이미 받은 바이트로, 그대로 다음 단계에 넘긴다.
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

/** 틀 머리(종류 1바이트, 길이 4바이트 big-endian)를 만든다. data 가 아니면 length 는 0 이어야 한다. */
export function encodeRelayFrameHeader(kind: RelayFrameKind, length: number): Uint8Array {
    const header = new Uint8Array(RELAY_FRAME_HEADER_BYTES);
    const view = new DataView(header.buffer);
    view.setUint8(0, FRAME_CODES[kind]);
    view.setUint32(1, kind === 'data' ? length : 0);
    return header;
}

/**
 * 받은 바이트를 데이터 틀로 나눈다. 틀이 여러 조각으로 나뉘어 와도 되고, 한 조각에 여러 틀이 와도 된다.
 * 모르는 종류, 너무 긴 길이, 내용이 붙은 end·reset 을 받으면 invalid 를 돌려주고 그 뒤로는 쓰지 않는다.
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
        // 남은 조각은 복사해 둔다. 돌려준 payload 가 가리키는 바이트를 다음 조각이 덮지 않게 한다.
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
