import { describe, expect, it } from 'vitest';

import { failedExecResult } from 'airlock-common/claude-code/exec';

import type { RemoteContext } from './model';
import { applyEdit, buildExecRequest, buildGlobArgs, buildGrepArgs, buildMcpConfig, DEFAULT_BASH_TIMEOUT_MS, DEFAULT_GREP_HEAD_LIMIT, GLOB_RESULT_LIMIT, isAuthorized, isBinary, MAX_BASH_TIMEOUT_MS, MAX_LINE_LENGTH, MAX_TOOL_OUTPUT_CHARS, paginate, ReadTracker, remoteUnavailableMessage, renderExec, renderGlob, renderGrep, renderRead, resolveRemotePath } from './service';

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

describe('applyEdit', () => {
    it('replaces a unique occurrence literally', () => {
        expect(applyEdit('a $1 b', '$1', '$&x', false)).toEqual({ ok: true, text: 'a $&x b', count: 1 });
    });

    it('rejects missing, ambiguous and no-op edits', () => {
        expect(applyEdit('abc', 'z', 'y', false).ok).toBe(false);
        const ambiguous = applyEdit('x x', 'x', 'y', false);
        expect(ambiguous.ok === false && ambiguous.error).toContain('Found 2 matches');
        expect(applyEdit('abc', 'a', 'a', false).ok).toBe(false);
        expect(applyEdit('abc', '', 'y', false).ok).toBe(false);
    });

    it('replaces every occurrence with replace_all', () => {
        expect(applyEdit('x x x', 'x', 'y', true)).toEqual({ ok: true, text: 'y y y', count: 3 });
    });

    it('matches LF input against CRLF files and keeps CRLF', () => {
        expect(applyEdit('one\r\ntwo\r\n', 'one\ntwo', 'uno\ndos', false)).toEqual({ ok: true, text: 'uno\r\ndos\r\n', count: 1 });
    });

    it('keeps a leading BOM untouched', () => {
        expect(applyEdit('\uFEFFkey=1', 'key=1', 'key=2', false)).toEqual({ ok: true, text: '\uFEFFkey=2', count: 1 });
    });
});

describe('ReadTracker', () => {
    it('requires a read and an unchanged modification time', () => {
        const tracker = new ReadTracker();
        expect(tracker.check('/p/a', 10)).toBe('not-read');
        tracker.record('/p/a', 10);
        expect(tracker.check('/p/a', 10)).toBe('ok');
        expect(tracker.check('/p/a', 11)).toBe('modified');
    });
});

describe('remoteUnavailableMessage', () => {
    it('explains how to install airlock-remote', () => {
        const message = remoteUnavailableMessage("command 'airlock-remote.exec' not found");
        expect(message).toContain("command 'airlock-remote.exec' not found");
        expect(message).toContain('Install from VSIX');
        expect(message).toContain('Show Local');
        expect(message).toContain('Reload Window');
    });
});

describe('ripgrep arguments', () => {
    it('lists files for Glob newest first and ends with the base path', () => {
        const args = buildGlobArgs('**/*.c', '/home/user/proj');
        expect(args).toEqual(expect.arrayContaining(['--files', '--sortr', 'modified', '--no-config']));
        expect(args.slice(-4)).toEqual(['--glob', '**/*.c', '--', '/home/user/proj']);
    });

    it('defaults Grep to files_with_matches and passes the pattern safely', () => {
        const args = buildGrepArgs({ pattern: '-foo' }, '/home/user/proj');
        expect(args).toContain('--files-with-matches');
        expect(args.slice(-4)).toEqual(['--regexp', '-foo', '--', '/home/user/proj']);
    });

    it('maps content options', () => {
        const args = buildGrepArgs({ pattern: 'x', output_mode: 'content', '-i': true, '-A': 2, glob: '*.h', type: 'c', multiline: true }, '/p');
        expect(args).toEqual(expect.arrayContaining(['--with-filename', '--line-number', '--after-context', '2', '--ignore-case', '--glob', '*.h', '--type', 'c', '--multiline', '--multiline-dotall']));
        expect(buildGrepArgs({ pattern: 'x', output_mode: 'content', '-n': false, '-C': 1, '-A': 3 }, '/p')).toEqual(expect.not.arrayContaining(['--line-number', '--after-context']));
        expect(buildGrepArgs({ pattern: 'x', output_mode: 'count' }, '/p')).toContain('--count');
    });
});

describe('renderGlob and renderGrep', () => {
    const rg = (stdout: string, exitCode = 0, stderr = '') => ({ ...OK_RESULT, stdout, exitCode, stderr });

    it('reports no results for exit code 1', () => {
        expect(renderGlob(rg('', 1))).toEqual({ text: 'No files found', isError: false });
        expect(renderGrep(rg('', 1), { pattern: 'x', output_mode: 'content' })).toEqual({ text: 'No matches found', isError: false });
    });

    it('treats ripgrep errors without output as tool errors', () => {
        expect(renderGrep(rg('', 2, 'regex parse error'), { pattern: '(' }).text).toContain('regex parse error');
        expect(renderGlob(failedExecResult('not available')).isError).toBe(true);
    });

    it('truncates Glob to the result limit', () => {
        const files = Array.from({ length: GLOB_RESULT_LIMIT + 5 }, (_, index) => `/p/${index}.c`).join('\n');
        const text = renderGlob(rg(files)).text;
        expect(text.split('\n').filter((line) => line.startsWith('/p/'))).toHaveLength(GLOB_RESULT_LIMIT);
        expect(text).toContain('truncated');
    });

    it('formats files, counts and paginated content', () => {
        expect(renderGrep(rg('/p/a.c\n/p/b.c\n'), { pattern: 'x' }).text).toBe('Found 2 files\n/p/a.c\n/p/b.c');
        expect(renderGrep(rg('/p/a:b.c:2\n/p/c.c:3\n'), { pattern: 'x', output_mode: 'count' }).text).toContain('Found 5 total occurrences across 2 files.');
        const lines = Array.from({ length: DEFAULT_GREP_HEAD_LIMIT + 1 }, (_, index) => `/p/a.c:${index}:x`).join('\n');
        expect(renderGrep(rg(lines), { pattern: 'x', output_mode: 'content' }).text).toContain(`limit: ${DEFAULT_GREP_HEAD_LIMIT}, offset: 0`);
    });

    it('paginates with offset and unlimited head_limit', () => {
        expect(paginate([1, 2, 3, 4], 1, 2)).toEqual({ items: [2, 3], truncated: true });
        expect(paginate([1, 2, 3], 0, 0)).toEqual({ items: [1, 2, 3], truncated: false });
    });
});
