import { EXEC_PROTOCOL_VERSION } from 'airlock-common/claude-code/exec';
import { describe, expect, it } from 'vitest';

import { OutputBuffer, ripgrepCandidates, shellInvocation, validateRequest, validateRipgrepRequest } from './service';

const VALID = { version: EXEC_PROTOCOL_VERSION, command: 'ls', cwd: '/home/user/proj', timeoutMs: 1000, maxOutputBytes: 1024 };

describe('shellInvocation', () => {
    it('uses the login shell when available', () => {
        expect(shellInvocation('ls', '/bin/bash')).toEqual({ file: '/bin/bash', args: ['-c', 'ls'] });
    });

    it('falls back to /bin/sh', () => {
        expect(shellInvocation('ls', undefined).file).toBe('/bin/sh');
        expect(shellInvocation('ls', '  ').file).toBe('/bin/sh');
    });
});

describe('validateRequest', () => {
    it('accepts a well formed request', () => {
        expect(validateRequest(VALID)).toEqual(VALID);
    });

    it('rejects malformed requests with a reason', () => {
        expect(validateRequest(null)).toBeTypeOf('string');
        expect(validateRequest({ ...VALID, version: 99 })).toContain('protocol version');
        expect(validateRequest({ ...VALID, command: ' ' })).toBe('command is empty');
        expect(validateRequest({ ...VALID, cwd: 'relative' })).toContain('absolute');
        expect(validateRequest({ ...VALID, timeoutMs: 0 })).toContain('positive');
    });
});

describe('validateRipgrepRequest', () => {
    const RIPGREP = { version: EXEC_PROTOCOL_VERSION, args: ['--files', '/home/user/proj'], cwd: '/home/user/proj', timeoutMs: 1000, maxOutputBytes: 1024 };

    it('accepts a well formed request', () => {
        expect(validateRipgrepRequest(RIPGREP)).toEqual(RIPGREP);
    });

    it('rejects missing or non-string args and shares the common checks', () => {
        expect(validateRipgrepRequest({ ...RIPGREP, args: [] })).toContain('args');
        expect(validateRipgrepRequest({ ...RIPGREP, args: ['--files', 1] })).toContain('args');
        expect(validateRipgrepRequest({ ...RIPGREP, cwd: 'relative' })).toContain('absolute');
        expect(validateRipgrepRequest({ ...RIPGREP, version: 99 })).toContain('protocol version');
    });
});

describe('ripgrepCandidates', () => {
    it('prefers the per-platform ripgrep-universal package and falls back to @vscode/ripgrep', () => {
        expect(ripgrepCandidates('/srv/vscode/server', 'linux', 'x64')).toEqual([
            '/srv/vscode/server/node_modules/@vscode/ripgrep-universal/bin/linux-x64/rg',
            '/srv/vscode/server/node_modules/@vscode/ripgrep/bin/rg',
            '/srv/vscode/server/node_modules.asar.unpacked/@vscode/ripgrep-universal/bin/linux-x64/rg',
            '/srv/vscode/server/node_modules.asar.unpacked/@vscode/ripgrep/bin/rg',
        ]);
    });

    it('uses rg.exe and Windows separators on Windows', () => {
        expect(ripgrepCandidates('C:\\VSCode\\resources\\app', 'win32', 'x64')[0]).toBe('C:\\VSCode\\resources\\app\\node_modules\\@vscode\\ripgrep-universal\\bin\\win32-x64\\rg.exe');
    });
});

describe('OutputBuffer', () => {
    it('keeps everything under the limit', () => {
        const buffer = new OutputBuffer(10);
        buffer.append(Buffer.from('abc'));
        buffer.append(Buffer.from('def'));
        expect(buffer.text()).toBe('abcdef');
        expect(buffer.truncated).toBe(false);
    });

    it('drops bytes beyond the limit and records truncation', () => {
        const buffer = new OutputBuffer(4);
        buffer.append(Buffer.from('abc'));
        buffer.append(Buffer.from('def'));
        buffer.append(Buffer.from('ghi'));
        expect(buffer.text()).toBe('abcd');
        expect(buffer.truncated).toBe(true);
    });
});
