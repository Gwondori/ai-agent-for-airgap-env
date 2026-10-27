import { CODEX_PROTOCOL_VERSION } from 'airlock-common/codex';
import { describe, expect, it } from 'vitest';

import { codexPaths, codexTargetFor, execServerArgs, forwardTarget, isExecServerCommandLine, ownerPidOf, parseListenPort, pidFileName, runDir, tokenSha256, toWebSocketUrl, validateCodexRequest } from './service';

describe('codexTargetFor', () => {
    it('maps supported remotes to the bundle directory of the official extension', () => {
        expect(codexTargetFor('linux', 'x64')).toEqual({ vsixTarget: 'linux-x64', binDir: 'linux-x86_64' });
        expect(codexTargetFor('linux', 'arm64')).toEqual({ vsixTarget: 'linux-arm64', binDir: 'linux-aarch64' });
        expect(codexTargetFor('darwin', 'arm64')).toEqual({ vsixTarget: 'darwin-arm64', binDir: 'macos-aarch64' });
        expect(codexTargetFor('darwin', 'x64')).toEqual({ vsixTarget: 'darwin-x64', binDir: 'macos-x86_64' });
    });

    it('rejects unsupported remotes', () => {
        expect(codexTargetFor('win32', 'x64')).toBeUndefined();
        expect(codexTargetFor('linux', 'ia32')).toBeUndefined();
    });
});

describe('validateCodexRequest', () => {
    it('accepts a well formed request', () => {
        expect(validateCodexRequest({ version: CODEX_PROTOCOL_VERSION, extensionVersion: '26.1007.21434' })).toEqual({ version: CODEX_PROTOCOL_VERSION, extensionVersion: '26.1007.21434' });
    });

    it('rejects other protocol versions and unsafe versions', () => {
        expect(validateCodexRequest(null)).toBeTypeOf('string');
        expect(validateCodexRequest({ version: 99, extensionVersion: '1.0.0' })).toContain('protocol version');
        expect(validateCodexRequest({ version: CODEX_PROTOCOL_VERSION, extensionVersion: '../etc' })).toContain('invalid extension version');
        expect(validateCodexRequest({ version: CODEX_PROTOCOL_VERSION, extensionVersion: '1..2' })).toContain('invalid extension version');
        expect(validateCodexRequest({ version: CODEX_PROTOCOL_VERSION, extensionVersion: 'a/b' })).toContain('invalid extension version');
    });
});

describe('codexPaths', () => {
    it('keeps every file under ~/.airlock/codex/<version>', () => {
        const paths = codexPaths('/home/u', '26.1007.21434', { vsixTarget: 'linux-x64', binDir: 'linux-x86_64' });
        expect(paths).toEqual({
            installDir: '/home/u/.airlock/codex/26.1007.21434/linux-x86_64',
            executable: '/home/u/.airlock/codex/26.1007.21434/linux-x86_64/codex',
            uploadPath: '/home/u/.airlock/codex/26.1007.21434/linux-x86_64.tar.gz',
        });
        expect(runDir('/home/u')).toBe('/home/u/.airlock/codex/run');
    });
});

describe('pid files', () => {
    it('round trips the owner pid', () => {
        expect(ownerPidOf(pidFileName(4321))).toBe(4321);
        expect(ownerPidOf('notes.txt')).toBeUndefined();
        expect(ownerPidOf('abc.pid')).toBeUndefined();
    });
});

describe('exec-server invocation', () => {
    it('passes only the token hash', () => {
        const hash = tokenSha256('secret');
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        const args = execServerArgs(hash);
        expect(args).toContain(hash);
        expect(args.join(' ')).not.toContain('secret');
        expect(args.slice(0, 3)).toEqual(['exec-server', '--listen', 'ws://127.0.0.1:0']);
    });

    it('reads the port announced on stdout', () => {
        expect(parseListenPort('ws://127.0.0.1:44419\n')).toBe(44419);
        expect(parseListenPort('starting...')).toBeUndefined();
    });

    it('identifies exec-server processes by command line', () => {
        expect(isExecServerCommandLine('/home/u/.airlock/codex/1/linux-x86_64/codex\0exec-server\0--listen')).toBe(true);
        expect(isExecServerCommandLine('/usr/bin/python3\0server.py')).toBe(false);
    });
});

describe('port forwarding', () => {
    it('forwards the loopback port over http', () => {
        expect(forwardTarget(44419)).toBe('http://127.0.0.1:44419');
    });

    it('turns the forwarded address into a websocket address', () => {
        expect(toWebSocketUrl('http://localhost:51234/')).toBe('ws://localhost:51234');
        expect(toWebSocketUrl('https://example.test:8443/path')).toBe('wss://example.test:8443');
        expect(toWebSocketUrl('http://localhost/')).toBeUndefined();
        expect(toWebSocketUrl('not a url')).toBeUndefined();
    });
});
