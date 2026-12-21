import { describe, expect, it } from 'vitest';

import { findSocketUid, localProxyPort, parseProxyHead, plainResponse, portCandidates, proxyFromEnv, splitHostPort, STATUS_PATH } from './service';

describe('proxy request head', () => {
    it('reads CONNECT targets', () => {
        expect(parseProxyHead('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443')).toEqual({ kind: 'connect', host: 'api.anthropic.com', port: 443 });
        expect(parseProxyHead('CONNECT [::1]:8443 HTTP/1.1')).toEqual({ kind: 'connect', host: '::1', port: 8443 });
        expect(parseProxyHead('CONNECT api.anthropic.com HTTP/1.1').kind).toBe('invalid');
        expect(parseProxyHead('CONNECT a.com:99999 HTTP/1.1').kind).toBe('invalid');
    });

    it('rewrites plain HTTP requests for one request per connection', () => {
        const request = parseProxyHead('GET http://example.com:8080/a/b?c=1 HTTP/1.1\r\nHost: 127.0.0.1:21000\r\nProxy-Connection: keep-alive\r\nProxy-Authorization: Basic eA==\r\nConnection: keep-alive\r\nAccept: */*');
        expect(request).toEqual({ kind: 'forward', host: 'example.com', port: 8080, head: 'GET /a/b?c=1 HTTP/1.1\r\nHost: example.com:8080\r\nAccept: */*\r\nConnection: close\r\n\r\n' });
    });

    it('sets the Host header from the target and uses port 80 by default', () => {
        expect(parseProxyHead('POST http://example.com/ HTTP/1.0')).toEqual({ kind: 'forward', host: 'example.com', port: 80, head: 'POST / HTTP/1.0\r\nHost: example.com\r\nConnection: close\r\n\r\n' });
    });

    it('answers status checks and rejects the rest', () => {
        expect(parseProxyHead(`GET ${STATUS_PATH} HTTP/1.1`)).toEqual({ kind: 'status' });
        expect(parseProxyHead('GET / HTTP/1.1').kind).toBe('invalid');
        expect(parseProxyHead('GET https://example.com/ HTTP/1.1').kind).toBe('invalid');
        expect(parseProxyHead('SSH-2.0-OpenSSH').kind).toBe('invalid');
        expect(splitHostPort('user@evil.com:443', undefined)).toBeUndefined();
    });
});

describe('server environment', () => {
    it('prefers https_proxy and recognizes the local proxy URL', () => {
        expect(proxyFromEnv({ http_proxy: 'http://a', HTTPS_PROXY: 'http://b' })).toBe('http://b');
        expect(proxyFromEnv({ https_proxy: 'http://c', HTTPS_PROXY: 'http://b' })).toBe('http://c');
        expect(proxyFromEnv({})).toBeUndefined();
        expect(localProxyPort('http://127.0.0.1:21234/')).toBe(21234);
        expect(localProxyPort('http://127.0.0.1:21234')).toBe(21234);
        expect(localProxyPort('http://localhost:21234')).toBeUndefined();
        expect(localProxyPort('http://proxy.corp:3128')).toBeUndefined();
        expect(localProxyPort(undefined)).toBeUndefined();
    });
});

describe('socket owner', () => {
    const table = [
        '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
        '   0: 0100007F:52E2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 111 1 0000000000000000 100 0 0 10 0',
        '   1: 0100007F:B3A8 0100007F:52E2 01 00000000:00000000 00:00000000 00000000  1001        0 222 1 0000000000000000 20 4 30 10 -1',
        '   2: 0100007F:52E2 0100007F:B3A8 01 00000000:00000000 00:00000000 00000000  1000        0 333 1 0000000000000000 20 4 30 10 -1',
    ].join('\n');

    it('finds the uid of the connecting side', () => {
        expect(findSocketUid(table, 0xb3a8, 0x52e2)).toBe(1001);
        expect(findSocketUid(table, 0xb3a9, 0x52e2)).toBeUndefined();
    });

    it('reads IPv4-mapped entries from tcp6', () => {
        const v6 = 'header\n   0: 0000000000000000FFFF00000100007F:B3A8 0000000000000000FFFF00000100007F:52E2 01 0:0 0:0 0 1002 0 9';
        expect(findSocketUid(v6, 0xb3a8, 0x52e2)).toBe(1002);
    });
});

describe('fixed port candidates', () => {
    it('starts at a per-user place and skips the ephemeral range', () => {
        expect(portCandidates('32768\t60999', 1000, 3)).toEqual([21000, 21001, 21002]);
        expect(portCandidates('32768 60999', 9999, 2)).toEqual([29999, 20000]);
        expect(portCandidates('21001 21001', 1000, 3)).toEqual([21000, 21002, 21003]);
        expect(portCandidates(undefined, 5, 1)).toEqual([20005]);
    });
});

describe('plain responses', () => {
    it('sets the byte length of the body', () => {
        expect(plainResponse(502, 'Bad Gateway', 'é')).toBe('HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 2\r\nConnection: close\r\n\r\né');
    });
});
