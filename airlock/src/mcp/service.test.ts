import { describe, expect, it } from 'vitest';

import { failedExecResult } from 'airlock-common/exec';

import type { RemoteContext } from './model';
import { buildExecRequest, buildMcpConfig, DEFAULT_BASH_TIMEOUT_MS, isAuthorized, isBinary, MAX_BASH_TIMEOUT_MS, MAX_LINE_LENGTH, MAX_TOOL_OUTPUT_CHARS, renderExec, renderRead, resolveRemotePath } from './service';

const OK_RESULT = { stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false, truncated: false };

const POSIX_CONTEXT: RemoteContext = { remoteAuthority: 'ssh-remote+host', remoteRoot: '/home/user/proj', shadowPath: '/Users/me/storage/shadows/abc', windows: false };
const WINDOWS_CONTEXT: RemoteContext = { ...POSIX_CONTEXT, shadowPath: 'C:\\Users\\me\\storage\\shadows\\abc', windows: true };

function encode(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

describe('resolveRemotePath', () => {
    it('keeps remote absolute paths and normalizes them', () => {
        expect(resolveRemotePath('/etc/hosts', POSIX_CONTEXT)).toEqual({ ok: true, path: '/etc/hosts' });
        expect(resolveRemotePath('/home/user/proj/src/../README.md', POSIX_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/README.md' });
    });

    it('resolves relative paths against the remote root', () => {
        expect(resolveRemotePath('src/main.c', POSIX_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/src/main.c' });
        expect(resolveRemotePath('src\\main.c', WINDOWS_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/src/main.c' });
    });

    it('maps shadow paths onto the remote root', () => {
        expect(resolveRemotePath('/Users/me/storage/shadows/abc/README.md', POSIX_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/README.md' });
        expect(resolveRemotePath('/Users/me/storage/shadows/abc', POSIX_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj' });
        expect(resolveRemotePath('c:\\users\\ME\\storage\\shadows\\abc\\src\\main.c', WINDOWS_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/src/main.c' });
    });

    it('treats rooted paths on Windows as remote paths', () => {
        expect(resolveRemotePath('/home/user/proj/README.md', WINDOWS_CONTEXT)).toEqual({ ok: true, path: '/home/user/proj/README.md' });
    });

    it('rejects empty, home relative and unrelated local paths', () => {
        expect(resolveRemotePath('  ', POSIX_CONTEXT).ok).toBe(false);
        expect(resolveRemotePath('~/notes.txt', POSIX_CONTEXT).ok).toBe(false);
        expect(resolveRemotePath('D:\\other\\file.txt', WINDOWS_CONTEXT).ok).toBe(false);
    });
});

describe('renderRead', () => {
    it('numbers lines like cat -n', () => {
        expect(renderRead(encode('a\nb\n'))).toEqual({ text: '     1\ta\n     2\tb', isError: false });
    });

    it('applies offset and limit and reports the range', () => {
        const result = renderRead(encode('1\n2\n3\n4\n'), 2, 2);
        expect(result.text).toBe('     2\t2\n     3\t3\n\n(lines 2-3 of 4)');
    });

    it('handles empty, binary and out of range input', () => {
        expect(renderRead(new Uint8Array()).text).toBe('The file is empty.');
        expect(renderRead(new Uint8Array([0x41, 0x00, 0x42])).isError).toBe(true);
        expect(renderRead(encode('only\n'), 5).isError).toBe(true);
    });

    it('truncates very long lines', () => {
        const result = renderRead(encode('x'.repeat(MAX_LINE_LENGTH + 10)));
        expect(result.text.endsWith('[truncated]')).toBe(true);
    });

    it('detects binary content by NUL bytes', () => {
        expect(isBinary(encode('text'))).toBe(false);
        expect(isBinary(new Uint8Array([1, 0, 2]))).toBe(true);
    });
});

describe('buildExecRequest', () => {
    it('runs from the remote root with the default timeout', () => {
        const request = buildExecRequest({ command: 'ls' }, POSIX_CONTEXT);
        expect(request.cwd).toBe('/home/user/proj');
        expect(request.command).toBe('ls');
        expect(request.timeoutMs).toBe(DEFAULT_BASH_TIMEOUT_MS);
    });

    it('clamps the timeout to the allowed range', () => {
        expect(buildExecRequest({ command: 'ls', timeout: MAX_BASH_TIMEOUT_MS * 2 }, POSIX_CONTEXT).timeoutMs).toBe(MAX_BASH_TIMEOUT_MS);
        expect(buildExecRequest({ command: 'ls', timeout: -5 }, POSIX_CONTEXT).timeoutMs).toBe(1);
    });
});

describe('renderExec', () => {
    it('joins stdout and stderr for a successful command', () => {
        expect(renderExec({ ...OK_RESULT, stdout: 'out\n', stderr: 'warn\n' })).toEqual({ text: 'out\nwarn', isError: false });
        expect(renderExec(OK_RESULT)).toEqual({ text: '(no output)', isError: false });
    });

    it('reports failures as errors', () => {
        expect(renderExec({ ...OK_RESULT, stderr: 'boom', exitCode: 2 })).toEqual({ text: 'boom\nExit code 2', isError: true });
        expect(renderExec({ ...OK_RESULT, exitCode: null, signal: 'SIGTERM', timedOut: true }).text).toContain('timed out');
        expect(renderExec({ ...OK_RESULT, exitCode: null, signal: 'SIGKILL' }).text).toContain('SIGKILL');
        expect(renderExec(failedExecResult('spawn /bin/zsh ENOENT'))).toEqual({ text: 'Failed to run the command on the remote host: spawn /bin/zsh ENOENT', isError: true });
    });

    it('marks and limits long output', () => {
        expect(renderExec({ ...OK_RESULT, stdout: 'x', truncated: true }).text).toBe('x\n[output truncated]');
        expect(renderExec({ ...OK_RESULT, stdout: 'y'.repeat(MAX_TOOL_OUTPUT_CHARS + 5) }).text.endsWith('[output truncated]')).toBe(true);
    });
});

describe('mcp config and auth', () => {
    it('points the CLI at the loopback endpoint with a bearer token', () => {
        expect(buildMcpConfig({ port: 4567, token: 'secret' })).toEqual({ mcpServers: { airlock: { type: 'http', url: 'http://127.0.0.1:4567/mcp', headers: { Authorization: 'Bearer secret' } } } });
    });

    it('accepts only the exact bearer token', () => {
        expect(isAuthorized('Bearer secret', 'secret')).toBe(true);
        expect(isAuthorized('Bearer wrong!', 'secret')).toBe(false);
        expect(isAuthorized('Basic secret', 'secret')).toBe(false);
        expect(isAuthorized(undefined, 'secret')).toBe(false);
    });
});
