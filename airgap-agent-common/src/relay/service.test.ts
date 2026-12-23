import { describe, expect, it } from 'vitest';

import type { RelayFrame } from './model';
import { RELAY_FRAME_HEADER_BYTES, RELAY_MAX_FRAME_BYTES, RELAY_MAX_LINE_BYTES } from './model';
import { encodeRelayFrameHeader, encodeRelayMessage, isRelayAllowed, normalizeHost, parseRelayAccepted, parseRelayBye, parseRelayHello, parseRelayOpen, parseRelayOpened, parseRelayReady, parseRelayRule, parseRelayRules, relayProbeTargets, RelayFrameDecoder, takeRelayLine } from './service';

describe('relay rules', () => {
    it('reads host names, wildcards, ports and IPv6', () => {
        expect(parseRelayRule('API.Anthropic.com')).toEqual({ host: 'api.anthropic.com', subdomains: false, ports: [443, 80] });
        expect(parseRelayRule(' *.claude.ai ')).toEqual({ host: 'claude.ai', subdomains: true, ports: [443, 80] });
        expect(parseRelayRule('example.com:8443')).toEqual({ host: 'example.com', subdomains: false, ports: [8443] });
        expect(parseRelayRule('[::1]:8080')).toEqual({ host: '::1', subdomains: false, ports: [8080] });
        expect(parseRelayRule('fe80::1')).toEqual({ host: 'fe80::1', subdomains: false, ports: [443, 80] });
        expect(parseRelayRule('10.0.0.1')).toEqual({ host: '10.0.0.1', subdomains: false, ports: [443, 80] });
    });

    it('rejects text that is not a host', () => {
        expect(parseRelayRule('')).toBeUndefined();
        expect(parseRelayRule('*')).toBeUndefined();
        expect(parseRelayRule('https://example.com')).toBeUndefined();
        expect(parseRelayRule('example.com/path')).toBeUndefined();
        expect(parseRelayRule('example.com:0')).toBeUndefined();
        expect(parseRelayRule('example.com:70000')).toBeUndefined();
        expect(parseRelayRule('bad_host.com')).toBeUndefined();
        expect(parseRelayRules(['ok.com', 3, 'no way'])).toEqual({ rules: [{ host: 'ok.com', subdomains: false, ports: [443, 80] }], invalid: ['3', 'no way'] });
    });

    it('matches hosts and ports', () => {
        const { rules } = parseRelayRules(['api.anthropic.com', '*.chatgpt.com', 'example.com:8443']);
        expect(isRelayAllowed('api.anthropic.com', 443, rules)).toBe(true);
        expect(isRelayAllowed('API.ANTHROPIC.COM.', 80, rules)).toBe(true);
        expect(isRelayAllowed('api.anthropic.com', 22, rules)).toBe(false);
        expect(isRelayAllowed('evil-api.anthropic.com', 443, rules)).toBe(false);
        expect(isRelayAllowed('ab.chatgpt.com', 443, rules)).toBe(true);
        expect(isRelayAllowed('chatgpt.com', 443, rules)).toBe(false);
        expect(isRelayAllowed('notchatgpt.com', 443, rules)).toBe(false);
        expect(isRelayAllowed('example.com', 8443, rules)).toBe(true);
        expect(isRelayAllowed('example.com', 443, rules)).toBe(false);
        expect(normalizeHost('[::1]')).toBe('::1');
    });

    it('picks exact hosts to probe directly', () => {
        const { rules } = parseRelayRules(['*.claude.ai', 'api.anthropic.com', 'API.anthropic.com:8443', 'chatgpt.com', 'example.com:8443', 'more.com']);
        expect(relayProbeTargets(rules, 3)).toEqual([{ host: 'api.anthropic.com', port: 443 }, { host: 'chatgpt.com', port: 443 }, { host: 'example.com', port: 8443 }]);
        expect(relayProbeTargets(parseRelayRules(['*.claude.ai']).rules, 3)).toEqual([]);
    });
});

describe('relay control lines', () => {
    const bytes = (text: string) => new TextEncoder().encode(text);

    it('splits the first line and keeps the rest', () => {
        const taken = takeRelayLine(bytes('{"ready":true}\nPAYLOAD'));
        expect(taken).not.toBe('tooLong');
        if (taken && taken !== 'tooLong') {
            expect(taken.line).toBe('{"ready":true}');
            expect(new TextDecoder().decode(taken.rest)).toBe('PAYLOAD');
        }
        expect(takeRelayLine(bytes('{"ready":'))).toBeUndefined();
    });

    it('stops at overlong lines', () => {
        expect(takeRelayLine(new Uint8Array(RELAY_MAX_LINE_BYTES + 1))).toBe('tooLong');
        expect(takeRelayLine(bytes(`${'x'.repeat(RELAY_MAX_LINE_BYTES + 1)}\n`))).toBe('tooLong');
    });

    it('round-trips messages and rejects malformed ones', () => {
        expect(parseRelayHello(encodeRelayMessage({ hello: 1, token: 't' }).trim())).toEqual({ hello: 1, token: 't' });
        expect(parseRelayReady(encodeRelayMessage({ ready: true }).trim())).toBe(true);
        expect(parseRelayOpen(encodeRelayMessage({ open: { host: 'a.com', port: 443 } }).trim())).toEqual({ open: { host: 'a.com', port: 443 } });
        expect(parseRelayOpened('{"opened":false,"error":"no"}')).toEqual({ opened: false, error: 'no' });
        expect(parseRelayOpened('{"opened":true}')).toEqual({ opened: true });
        expect(parseRelayHello('GET / HTTP/1.1')).toBeUndefined();
        expect(parseRelayOpen('{"open":{"host":"a.com","port":0}}')).toBeUndefined();
        expect(parseRelayOpen('[1]')).toBeUndefined();
        expect(parseRelayReady('{"ready":1}')).toBe(false);
    });
});

describe('relay accepted and bye lines', () => {
    it('reads only the exact messages', () => {
        expect(parseRelayAccepted(encodeRelayMessage({ accepted: true }).trim())).toBe(true);
        expect(parseRelayAccepted('{"accepted":"yes"}')).toBe(false);
        expect(parseRelayAccepted('{"opened":true}')).toBe(false);
        expect(parseRelayBye(encodeRelayMessage({ bye: true }).trim())).toBe(true);
        expect(parseRelayBye('{"accepted":true}')).toBe(false);
        expect(parseRelayBye('not json')).toBe(false);
    });
});

describe('relay frames', () => {
    const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
    const frame = (kind: RelayFrame['kind'], payload?: Uint8Array): Uint8Array => {
        const header = encodeRelayFrameHeader(kind, payload?.length ?? 0);
        const joined = new Uint8Array(header.length + (payload?.length ?? 0));
        joined.set(header, 0);
        if (payload) {
            joined.set(payload, header.length);
        }
        return joined;
    };
    const text = (frames: RelayFrame[] | 'invalid'): string[] => (frames === 'invalid' ? ['invalid'] : frames.map((f) => (f.kind === 'data' ? `data:${new TextDecoder().decode(f.payload)}` : f.kind)));

    it('writes a kind byte and a big-endian length', () => {
        expect(Array.from(encodeRelayFrameHeader('data', 258))).toEqual([0, 0, 0, 1, 2]);
        expect(Array.from(encodeRelayFrameHeader('end', 99))).toEqual([1, 0, 0, 0, 0]);
        expect(Array.from(encodeRelayFrameHeader('reset', 0))).toEqual([2, 0, 0, 0, 0]);
        expect(encodeRelayFrameHeader('data', 1)).toHaveLength(RELAY_FRAME_HEADER_BYTES);
    });

    it('reads several frames from one chunk', () => {
        const decoder = new RelayFrameDecoder();
        const chunk = new Uint8Array([...frame('data', bytes('hello')), ...frame('data', bytes(' world')), ...frame('end')]);
        expect(text(decoder.push(chunk))).toEqual(['data:hello', 'data: world', 'end']);
    });

    it('waits for frames split across chunks, one byte at a time', () => {
        const decoder = new RelayFrameDecoder();
        const all = new Uint8Array([...frame('data', bytes('split payload')), ...frame('reset')]);
        const seen: string[] = [];
        for (const byte of all) {
            seen.push(...text(decoder.push(new Uint8Array([byte]))));
        }
        expect(seen).toEqual(['data:split payload', 'reset']);
    });

    it('keeps returned payloads intact when later chunks arrive', () => {
        const decoder = new RelayFrameDecoder();
        const first = frame('data', bytes('first'));
        const second = frame('data', bytes('second'));
        const frames = decoder.push(new Uint8Array([...first, ...second.subarray(0, 3)]));
        expect(text(decoder.push(second.subarray(3)))).toEqual(['data:second']);
        expect(text(frames)).toEqual(['data:first']);
    });

    it('rejects unknown kinds, oversized lengths and end or reset with content', () => {
        expect(new RelayFrameDecoder().push(new Uint8Array([7, 0, 0, 0, 0]))).toBe('invalid');
        const big = encodeRelayFrameHeader('data', RELAY_MAX_FRAME_BYTES + 1);
        expect(new RelayFrameDecoder().push(big)).toBe('invalid');
        expect(new RelayFrameDecoder().push(new Uint8Array([1, 0, 0, 0, 3]))).toBe('invalid');
        const decoder = new RelayFrameDecoder();
        expect(decoder.push(new Uint8Array([9, 0, 0, 0, 0]))).toBe('invalid');
        expect(decoder.push(frame('end'))).toBe('invalid');
    });
});
