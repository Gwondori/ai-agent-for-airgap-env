import { describe, expect, it } from 'vitest';

import { cliOwnsServer, findSocketUid, isServerMain, localProxyPort, parentProcessArgument, parseProbeTargets, parseProxyHead, parseRelayRecord, planServerStop, plainResponse, portCandidates, proxyFromEnv, splitHostPort, STATUS_PATH } from './service';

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

describe('relay record and probe request', () => {
    it('reads the record and drops bad values', () => {
        expect(parseRelayRecord('{"port":21000}')).toEqual({ port: 21000, off: undefined });
        expect(parseRelayRecord('{"off":21000}')).toEqual({ port: undefined, off: 21000 });
        expect(parseRelayRecord('{"port":"21000","off":70000}')).toEqual({ port: undefined, off: undefined });
        expect(parseRelayRecord('not json')).toEqual({ port: undefined, off: undefined });
        expect(parseRelayRecord(undefined)).toEqual({ port: undefined, off: undefined });
    });

    it('reads probe targets up to the limit', () => {
        const request = { probe: [{ host: 'API.anthropic.com', port: 443 }, { host: '*.claude.ai', port: 443 }, { host: 'a b', port: 443 }, { host: 'x.com', port: 0 }, { host: 'chatgpt.com', port: 443 }, { host: 'c.com', port: 443 }] };
        expect(parseProbeTargets(request, 2)).toEqual([{ host: 'api.anthropic.com', port: 443 }, { host: 'chatgpt.com', port: 443 }]);
        expect(parseProbeTargets(undefined, 2)).toEqual([]);
        expect(parseProbeTargets({ probe: 'api.anthropic.com' }, 2)).toEqual([]);
    });
});

describe('server process', () => {
    it('recognizes the VS Code Server main process', () => {
        expect(isServerMain(['/s/node', '/s/out/server-main.js', '--connection-token=x'])).toBe(true);
        expect(isServerMain(['/s/node', '--dns-result-order=ipv4first', '/s/out/bootstrap-fork', '--type=extensionHost'])).toBe(false);
        expect(isServerMain(['/s/node', '/s/out/server-cli.js', 'server-main.js'])).toBe(false);
        expect(isServerMain(['/s/node', '--inspect=0', '/s/out/server-main.js'])).toBe(true);
        expect(isServerMain([])).toBe(false);
    });
});

describe('server stop plan', () => {
    const agent = '/h/.vscode-server';
    const cli = `${agent}/code-abc`;
    const node = `${agent}/cli/servers/Stable-abc/server/node`;
    const table = [
        { pid: 100, parentPid: 1, groupId: 100, state: 'S', args: ['bash'] },
        { pid: 101, parentPid: 100, groupId: 100, state: 'S', args: ['sleep', '180'] },
        { pid: 110, parentPid: 100, groupId: 100, state: 'S', args: [cli, 'command-shell', '--cli-data-dir', `${agent}/cli`, '--parent-process-id', '100', '--on-host=127.0.0.1'] },
        { pid: 120, parentPid: 110, groupId: 100, state: 'S', args: ['sh', `${agent}/cli/servers/Stable-abc/server/bin/code-server`, '--connection-token=x'] },
        { pid: 121, parentPid: 120, groupId: 100, state: 'S', args: [node, `${agent}/cli/servers/Stable-abc/server/out/server-main.js`, '--connection-token=x'] },
        { pid: 130, parentPid: 121, groupId: 100, state: 'S', args: [node, '--dns-result-order=ipv4first', `${agent}/out/bootstrap-fork`, '--type=extensionHost'] },
        { pid: 200, parentPid: 1, groupId: 150, state: 'S', args: ['bash'] },
        { pid: 201, parentPid: 200, groupId: 150, state: 'S', args: ['sleep', '180'] },
        { pid: 210, parentPid: 200, groupId: 150, state: 'S', args: [cli, 'command-shell', '--parent-process-id=200'] },
        { pid: 300, parentPid: 1, groupId: 300, state: 'S', args: ['/h/other/.vscode-server/code-abc', 'command-shell', '--parent-process-id', '1'] },
        { pid: 400, parentPid: 1, groupId: 400, state: 'S', args: [`${agent}/code-def`, '--cli-data-dir', `${agent}/cli`, 'agent', 'host'] },
        { pid: 500, parentPid: 1, groupId: 500, state: 'S', args: [cli, 'command-shell', '--parent-process-id', '999'] },
    ];

    it('reads --parent-process-id', () => {
        expect(parentProcessArgument(['x', '--parent-process-id', '42'])).toBe(42);
        expect(parentProcessArgument(['x', '--parent-process-id=7'])).toBe(7);
        expect(parentProcessArgument(['x', '--parent-process-id', 'abc'])).toBeUndefined();
        expect(parentProcessArgument(['x'])).toBeUndefined();
    });

    it('stops the server, every CLI of the same install and the SSH sessions that started them', () => {
        const plan = planServerStop(121, table);
        expect(plan?.pids.sort((a, b) => a - b)).toEqual([110, 121, 200, 201, 210, 500]);
        expect(plan?.groups).toEqual([100]);
    });

    it('leaves other installs, the agent host and unrelated parents alone', () => {
        const plan = planServerStop(121, table);
        expect(plan?.pids).not.toContain(300);
        expect(plan?.pids).not.toContain(400);
        expect(plan?.pids).not.toContain(1);
        expect(plan?.groups).not.toContain(1);
    });

    it('stops the SSH session group when the install shell runs under the session shell', () => {
        // Real layout (cm3588, Remote-SSH 0.128): sshd -> bash (group leader) -> sh (install script) -> CLI -> bin/code-server -> server-main.
        const session = [
            { pid: 1000, parentPid: 999, groupId: 1000, state: 'S', args: ['bash'] },
            { pid: 1001, parentPid: 1000, groupId: 1000, state: 'S', args: ['sh'] },
            { pid: 1002, parentPid: 1001, groupId: 1000, state: 'S', args: ['sleep', '180'] },
            { pid: 1010, parentPid: 1001, groupId: 1000, state: 'S', args: [cli, 'command-shell', '--parent-process-id', '1001'] },
            { pid: 1020, parentPid: 1010, groupId: 1000, state: 'S', args: ['sh', `${agent}/cli/servers/Stable-abc/server/bin/code-server`] },
            { pid: 1021, parentPid: 1020, groupId: 1000, state: 'S', args: [node, `${agent}/cli/servers/Stable-abc/server/out/server-main.js`] },
        ];
        expect(planServerStop(1021, session)).toEqual({ pids: [1021, 1010], groups: [1000] });
    });

    it('finds the CLI of a later session when the session that started the server is gone', () => {
        // Real layout (cm3588): the session that started the server ended, so the parent of the bin/code-server shell became init, and the CLI of the next connection reuses this server.
        const orphan = [
            { pid: 2020, parentPid: 1, groupId: 2000, state: 'S', args: ['sh', `${agent}/cli/servers/Stable-abc/server/bin/code-server`] },
            { pid: 2021, parentPid: 2020, groupId: 2000, state: 'S', args: [node, `${agent}/cli/servers/Stable-abc/server/out/server-main.js`] },
            { pid: 3000, parentPid: 2999, groupId: 3000, state: 'S', args: ['bash'] },
            { pid: 3001, parentPid: 3000, groupId: 3000, state: 'S', args: ['sh'] },
            { pid: 3010, parentPid: 3001, groupId: 3000, state: 'S', args: [cli, 'command-shell', '--cli-data-dir', `${agent}/cli/`, '--parent-process-id', '3001'] },
            { pid: 3100, parentPid: 1, groupId: 3100, state: 'S', args: ['/h/other/code-abc', 'command-shell', '--cli-data-dir', '/h/other/cli', '--parent-process-id', '1'] },
            { pid: 3200, parentPid: 1, groupId: 3200, state: 'S', args: [`${agent}/code-abc`, 'command-shell', '--cli-data-dir', `${agent}/cl`, '--parent-process-id', '1'] },
        ];
        expect(planServerStop(2021, orphan)).toEqual({ pids: [2021, 3010], groups: [3000] });
    });

    it('matches a CLI to a server by its data folder', () => {
        expect(cliOwnsServer([cli, 'command-shell', '--cli-data-dir', `${agent}/cli`], node)).toBe(true);
        expect(cliOwnsServer([cli, 'command-shell', `--cli-data-dir=${agent}/cli/`], node)).toBe(true);
        expect(cliOwnsServer([cli, 'command-shell', '--cli-data-dir', `${agent}/cl`], node)).toBe(false);
        expect(cliOwnsServer([cli, 'command-shell'], node)).toBe(false);
        expect(cliOwnsServer(['C:\\v\\code.exe', 'command-shell', '--cli-data-dir', 'C:\\v\\cli'], 'C:\\v\\cli\\servers\\node.exe')).toBe(true);
    });

    it('never targets init, process 0 or group 0 and 1', () => {
        // If the parent of the CLI really is pid 1 and its group is also 1, group 1 would be killed, but kill(-1) goes to every process that can receive the signal.
        const risky = [
            { pid: 1, parentPid: 0, groupId: 1, state: 'S', args: ['/sbin/init'] },
            { pid: 2, parentPid: 1, groupId: 0, state: 'S', args: ['/init'] },
            { pid: 5010, parentPid: 1, groupId: 1, state: 'S', args: [cli, 'command-shell', '--cli-data-dir', `${agent}/cli`, '--parent-process-id', '1'] },
            { pid: 5020, parentPid: 2, groupId: 0, state: 'S', args: [cli, 'command-shell', '--cli-data-dir', `${agent}/cli`, '--parent-process-id', '2'] },
            { pid: 5021, parentPid: 5010, groupId: 1, state: 'S', args: [node, `${agent}/cli/servers/Stable-abc/server/out/server-main.js`] },
        ];
        const plan = planServerStop(5021, risky);
        expect(plan?.groups).toEqual([]);
        expect(plan?.pids.every((pid) => pid >= 2)).toBe(true);
        expect(plan?.pids.sort((a, b) => a - b)).toEqual([5010, 5020, 5021]);
        expect(planServerStop(1, [{ pid: 1, parentPid: 0, groupId: 1, state: 'S', args: [node, '/s/out/server-main.js'] }])).toBeUndefined();
    });

    it('stops only the server when no CLI started it', () => {
        const direct = [{ pid: 50, parentPid: 40, groupId: 40, state: 'S', args: ['bash'] }, { pid: 51, parentPid: 50, groupId: 40, state: 'S', args: [node, '/s/out/server-main.js'] }];
        expect(planServerStop(51, direct)).toEqual({ pids: [51], groups: [] });
    });

    it('refuses when the parent is not the server', () => {
        expect(planServerStop(130, table)).toBeUndefined();
        expect(planServerStop(9999, table)).toBeUndefined();
    });
});

describe('plain responses', () => {
    it('sets the byte length of the body', () => {
        expect(plainResponse(502, 'Bad Gateway', 'é')).toBe('HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 2\r\nConnection: close\r\n\r\né');
    });
});
