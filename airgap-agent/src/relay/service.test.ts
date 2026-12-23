import { describe, expect, it } from 'vitest';

import { blockedNotice, blockedTarget, BUILT_IN_RELAY_DOMAINS, effectiveHostProxy, isSetupReopenRequest, mergeRelayDomains, parseEndpoint, parseEvents, parsePrepareResult, parseRelayHosts, parseRemoteStatus, parseStartResult, relayConfigState, relayProxyUrl, sshProxyKey, withBlocked, withHostProxy, withoutHostProxy } from './service';

const hex = (text: string) => Buffer.from(text).toString('hex');

describe('Remote-SSH host key', () => {
    it('uses the host alias or the hostName of encoded authorities', () => {
        expect(sshProxyKey('ssh-remote+cm3588-local')).toBe('cm3588-local');
        expect(sshProxyKey(`ssh-remote+${hex('{"hostName":"10.0.0.5","user":"me","port":2222}')}`)).toBe('10.0.0.5');
        expect(sshProxyKey('ssh-remote+cafe')).toBe('cafe');
        expect(sshProxyKey('wsl+Ubuntu')).toBeUndefined();
        expect(sshProxyKey('dev-container+abc')).toBeUndefined();
        expect(sshProxyKey('ssh-remote+')).toBeUndefined();
    });
});

describe('Remote-SSH proxy settings', () => {
    const url = relayProxyUrl(21000);

    it('adds the host and keeps an all-hosts value under *', () => {
        expect(withHostProxy(undefined, 'a', url)).toEqual({ a: url });
        expect(withHostProxy('', 'a', url)).toEqual({ a: url });
        expect(withHostProxy('http://corp:3128', 'a', url)).toEqual({ '*': 'http://corp:3128', a: url });
        expect(withHostProxy({ b: 'http://x' }, 'a', url)).toEqual({ b: 'http://x', a: url });
        expect(withHostProxy({ b: 3 }, 'a', url)).toBeUndefined();
        expect(withHostProxy(['x'], 'a', url)).toBeUndefined();
    });

    it('removes only its own value', () => {
        expect(withoutHostProxy({ a: url, b: 'http://x' }, 'a', url)).toEqual({ changed: true, value: { b: 'http://x' } });
        expect(withoutHostProxy({ a: url }, 'a', url)).toEqual({ changed: true, value: undefined });
        expect(withoutHostProxy({ a: 'http://mine' }, 'a', url)).toEqual({ changed: false, value: { a: 'http://mine' } });
        expect(withoutHostProxy('http://corp:3128', 'a', url)).toEqual({ changed: false, value: undefined });
    });

    it('resolves the value Remote-SSH uses for a host', () => {
        expect(effectiveHostProxy({ a: url, '*': 'http://corp' }, 'a')).toBe(url);
        expect(effectiveHostProxy({ '*': 'http://corp' }, 'b')).toBe('http://corp');
        expect(effectiveHostProxy('http://corp', 'b')).toBe('http://corp');
        expect(effectiveHostProxy('', 'b')).toBeUndefined();
    });

    it('compares the record with both settings', () => {
        expect(relayConfigState(undefined, { a: url }, { a: url }, 'a')).toBe('off');
        expect(relayConfigState({ port: 21000 }, { a: url }, { a: url }, 'a')).toBe('on');
        expect(relayConfigState({ port: 21000 }, { a: url }, { a: 'http://mine' }, 'a')).toBe('overridden');
        expect(relayConfigState({ port: 21000 }, undefined, undefined, 'a')).toBe('overridden');
    });
});

describe('stored records and remote replies', () => {
    it('drops broken host records', () => {
        expect(parseRelayHosts({ a: { port: 21000 }, b: { port: 0 }, c: 'x' })).toEqual({ a: { port: 21000 } });
        expect(parseRelayHosts(undefined)).toEqual({});
    });

    it('reads the tunnel endpoint', () => {
        expect(parseEndpoint('http://localhost:44781/')).toEqual({ host: '127.0.0.1', port: 44781 });
        expect(parseEndpoint('http://127.0.0.1:44781')).toEqual({ host: '127.0.0.1', port: 44781 });
        expect(parseEndpoint('http://[::1]:44781/')).toEqual({ host: '::1', port: 44781 });
        expect(parseEndpoint('http://localhost/')).toBeUndefined();
        expect(parseEndpoint('nonsense')).toBeUndefined();
    });

    it('checks remote replies', () => {
        expect(parsePrepareResult({ port: 21000 })).toEqual({ port: 21000 });
        expect(parsePrepareResult({ port: '21000' })).toBeUndefined();
        expect(parseRemoteStatus({ envProxy: 'http://127.0.0.1:21000/', envPort: 21000, proxy: 'serving', idleConnections: 4, internet: 'blocked' })).toEqual({ envProxy: 'http://127.0.0.1:21000/', envPort: 21000, recordedPort: undefined, proxy: 'serving', idleConnections: 4, internet: 'blocked' });
        expect(parseRemoteStatus({ proxy: 'stopped', idleConnections: 0, internet: 'maybe' })?.internet).toBe('unknown');
        expect(parseRemoteStatus({ proxy: 'odd', idleConnections: 0 })).toBeUndefined();
        expect(parseStartResult({ endpoint: 'http://localhost:1/', token: 'ab', proxy: 'standby' })).toEqual({ endpoint: 'http://localhost:1/', token: 'ab', proxy: 'standby' });
        expect(parseEvents({ next: 3, events: [{ kind: 'directFailed', host: 'a.com', port: 443, reason: 'r' }, { kind: 'proxyState', proxy: 'conflict' }, { kind: 'odd' }] })).toEqual({ next: 3, events: [{ kind: 'directFailed', host: 'a.com', port: 443, reason: 'r' }, { kind: 'proxyState', proxy: 'conflict' }] });
    });

    it('reopens the setup only for a recent request of the same host', () => {
        const request = { host: 'cm3588-local', at: 1_000 };
        expect(isSetupReopenRequest(request, 'cm3588-local', 5_000, 60_000)).toBe(true);
        expect(isSetupReopenRequest(request, 'other', 5_000, 60_000)).toBe(false);
        expect(isSetupReopenRequest(request, 'cm3588-local', 61_000, 60_000)).toBe(false);
        expect(isSetupReopenRequest(request, 'cm3588-local', 500, 60_000)).toBe(false);
        expect(isSetupReopenRequest(undefined, 'cm3588-local', 5_000, 60_000)).toBe(false);
    });
});

describe('relay list', () => {
    it('puts the user domains after the built-in ones without duplicates', () => {
        expect(mergeRelayDomains(['api.anthropic.com', '*.oaiusercontent.com'], [' git.example.com ', 'API.anthropic.com', 3, '', 'git.example.com'])).toEqual(['api.anthropic.com', '*.oaiusercontent.com', 'git.example.com']);
    });

    it('relays what Claude Code and Codex use and leaves usage reports out', () => {
        expect(BUILT_IN_RELAY_DOMAINS).toEqual(expect.arrayContaining(['api.anthropic.com', 'platform.claude.com', 'mcp-proxy.anthropic.com', 'chatgpt.com', 'auth.openai.com', '*.oaiusercontent.com']));
        expect(BUILT_IN_RELAY_DOMAINS.some((domain) => domain.includes('datadoghq'))).toBe(false);
    });
});

describe('unreachable domains', () => {
    it('names them so that the name can go on the relay list', () => {
        expect(blockedTarget('MCP.Example.com', 443)).toEqual({ host: 'MCP.Example.com', port: 443, domain: 'mcp.example.com', relayable: true });
        expect(blockedTarget('git.example.com', 8443)).toMatchObject({ domain: 'git.example.com:8443', relayable: true });
        expect(blockedTarget('2001:db8::1', 443)).toMatchObject({ domain: '[2001:db8::1]', relayable: true });
        expect(blockedTarget('2001:db8::1', 8080)).toMatchObject({ domain: '[2001:db8::1]:8080', relayable: true });
        expect(blockedTarget('bad_host!', 443)).toMatchObject({ relayable: false });
    });

    it('keeps one entry per domain and drops the oldest past the limit', () => {
        const a = blockedTarget('a.com', 443);
        const list = withBlocked([], a, 2);
        expect(withBlocked(list, blockedTarget('A.com', 443), 2)).toBe(list);
        expect(withBlocked(withBlocked(list, blockedTarget('b.com', 443), 2), blockedTarget('c.com', 443), 2).map((item) => item.domain)).toEqual(['b.com', 'c.com']);
    });

    it('tells about them in one notice', () => {
        expect(blockedNotice(['a.com'], 'cm3588')).toBe('a.com could not be reached from cm3588. It is not on the relay list, so the remote host tried to connect to it directly.');
        expect(blockedNotice(['a.com', 'b.com'], 'cm3588')).toBe('2 domains could not be reached from cm3588: a.com, b.com. They are not on the relay list, so the remote host tried to connect to them directly.');
        expect(blockedNotice(['a.com', 'b.com', 'c.com', 'd.com', 'e.com'], 'cm3588')).toContain(': a.com, b.com, c.com and 2 more.');
    });
});
