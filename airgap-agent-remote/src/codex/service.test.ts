import { describe, expect, it } from 'vitest';

import { chunk, cliRelativePath, codexHomeFromShellHome, HOME_PROBE_END, HOME_PROBE_START, homeProbeCommand, isRolloutPath, isSameRollout, parseHomeProbe, parseIndexRequest, resolveCodexHome, rolloutPath, shouldProbeShell } from './service';

const HOME = '/home/u';
const THREAD = '01a16d47-0ecb-79b2-8d0d-fd4ea7e6efcf';
const ROLLOUT = `sessions/2026/10/24/rollout-2026-10-24T18-38-55-${THREAD}.jsonl.zst`;

/** 실제 경로가 입력과 같은 파일시스템. */
function identity(value: string): string {
    return value;
}

describe('Codex home like the official extension', () => {
    it('probes the login shell only in non-WSL remote windows without CODEX_HOME', () => {
        expect(shouldProbeShell(undefined, 'ssh-remote', '/bin/bash')).toBe(true);
        expect(shouldProbeShell('', 'ssh-remote', '/usr/bin/zsh')).toBe(true);
        expect(shouldProbeShell('/data/codex', 'ssh-remote', '/bin/bash')).toBe(false);
        expect(shouldProbeShell(undefined, undefined, '/bin/bash')).toBe(false);
        expect(shouldProbeShell(undefined, 'wsl', '/bin/bash')).toBe(false);
        expect(shouldProbeShell(undefined, 'ssh-remote', undefined)).toBe(false);
        expect(shouldProbeShell(undefined, 'ssh-remote', '/usr/bin/fish')).toBe(false);
        expect(shouldProbeShell(undefined, 'ssh-remote', '/bin/tcsh')).toBe(false);
    });

    it('prints both values between markers', () => {
        expect(homeProbeCommand()).toBe(`printf '\\n%s\\n%s\\n%s\\n%s\\n' '${HOME_PROBE_START}' "\${CODEX_HOME:-}" "$HOME" '${HOME_PROBE_END}'`);
    });

    it('reads the last marked block and ignores shell noise', () => {
        const out = `motd\n${HOME_PROBE_START}\nold\n/x\n${HOME_PROBE_END}\nnoise\n\n${HOME_PROBE_START}\n/data/codex\n/home/u\n${HOME_PROBE_END}\n`;
        expect(parseHomeProbe(out)).toEqual({ codexHome: '/data/codex', home: '/home/u' });
        expect(parseHomeProbe(`${HOME_PROBE_START}\r\n\r\n/home/u\r\n${HOME_PROBE_END}\r\n`)).toEqual({ codexHome: '', home: '/home/u' });
        expect(parseHomeProbe('nothing')).toBeUndefined();
        expect(parseHomeProbe(`${HOME_PROBE_START}\n\n/home/u\nbroken\n`)).toBeUndefined();
    });

    it('uses the environment, then the shell CODEX_HOME, then the shell HOME, then ~/.codex', () => {
        expect(resolveCodexHome('/env/codex', { codexHome: '/shell/codex', home: '/other' }, HOME, identity)).toBe('/env/codex');
        expect(resolveCodexHome(undefined, { codexHome: '/shell/codex', home: HOME }, HOME, identity)).toBe('/shell/codex');
        expect(resolveCodexHome(undefined, { codexHome: '', home: '/nfs/u' }, HOME, identity)).toBe('/nfs/u/.codex');
        expect(resolveCodexHome(undefined, { codexHome: '', home: HOME }, HOME, identity)).toBe('/home/u/.codex');
        expect(resolveCodexHome(undefined, undefined, HOME, identity)).toBe('/home/u/.codex');
    });

    it('treats a shell HOME that resolves to the same place as the default', () => {
        const links: Record<string, string> = { '/home/u': '/data/u', '/link/u': '/data/u' };
        const realpath = (value: string): string => links[value] ?? value;
        expect(codexHomeFromShellHome('/link/u', HOME, realpath)).toBeUndefined();
        expect(codexHomeFromShellHome('/other/u', HOME, realpath)).toBe('/other/u/.codex');
        expect(codexHomeFromShellHome('', HOME, realpath)).toBeUndefined();
        expect(codexHomeFromShellHome(HOME, HOME, realpath)).toBeUndefined();
    });

    it('falls back to the shell HOME as written when its real path is unknown', () => {
        const failing = (): string => {
            throw new Error('ENOENT');
        };
        expect(codexHomeFromShellHome('/gone/u', HOME, failing)).toBe('/gone/u/.codex');
    });

    it('resolves a host home with parent segments', () => {
        expect(codexHomeFromShellHome('/home/u', '/home/x/../u', (value) => (value === '/home/x/../u' ? '/home/u' : value))).toBeUndefined();
        expect(codexHomeFromShellHome('/home/x/../u', '/home/x/../u', identity)).toBe('/home/u/.codex');
    });
});

describe('Codex CLI location', () => {
    it('maps the platform to the bundled binary folder', () => {
        expect(cliRelativePath('linux', 'x64')).toBe('bin/linux-x86_64/codex');
        expect(cliRelativePath('linux', 'arm64')).toBe('bin/linux-aarch64/codex');
        expect(cliRelativePath('darwin', 'arm64')).toBe('bin/macos-aarch64/codex');
        expect(cliRelativePath('win32', 'x64')).toBe('bin/windows-x86_64/codex.exe');
        expect(cliRelativePath('linux', 'ia32')).toBeUndefined();
        expect(cliRelativePath('plan9', 'x64')).toBeUndefined();
    });
});

describe('index requests', () => {
    it('accepts conversation files under the session folders only', () => {
        expect(isRolloutPath(ROLLOUT)).toBe(true);
        expect(isRolloutPath(`archived_sessions/rollout-2026-10-24T18-38-55-${THREAD}.jsonl`)).toBe(true);
        expect(isRolloutPath(`rollout-x-${THREAD}.jsonl`)).toBe(false);
        expect(isRolloutPath('sessions/../auth.json')).toBe(false);
        expect(isRolloutPath('sessions/2026/../../config.toml')).toBe(false);
        expect(isRolloutPath('sessions//rollout-a.jsonl')).toBe(false);
        expect(isRolloutPath('memories/rollout-a.jsonl')).toBe(false);
        expect(isRolloutPath('sessions/2026/notes.txt')).toBe(false);
    });

    it('validates every thread and drops empty names', () => {
        const thread = { threadId: THREAD, relativePath: ROLLOUT, mtimeMs: 1 };
        expect(parseIndexRequest({ threads: [{ ...thread, name: 'fix build' }, { ...thread, name: '' }] })).toEqual({ threads: [{ ...thread, name: 'fix build' }, thread] });
        expect(parseIndexRequest({ threads: [{ ...thread, threadId: 'x' }] })).toBeUndefined();
        expect(parseIndexRequest({ threads: [{ ...thread, relativePath: '../auth.json' }] })).toBeUndefined();
        expect(parseIndexRequest({ threads: [{ ...thread, mtimeMs: Number.NaN }] })).toBeUndefined();
        expect(parseIndexRequest({ threads: [{ ...thread, name: 3 }] })).toBeUndefined();
        expect(parseIndexRequest(null)).toBeUndefined();
    });

    it('builds remote paths and recognizes the file Codex read', () => {
        expect(rolloutPath('/home/u/.codex', ROLLOUT)).toBe(`/home/u/.codex/${ROLLOUT}`);
        expect(isSameRollout(`/home/u/.codex/${ROLLOUT.replace('.zst', '')}`, ROLLOUT)).toBe(true);
        expect(isSameRollout(`/data/u/.codex/${ROLLOUT}`, ROLLOUT)).toBe(true);
        expect(isSameRollout(`/home/u/.codex/archived_sessions/rollout-2026-10-24T18-38-55-${THREAD}.jsonl`, ROLLOUT)).toBe(false);
        expect(isSameRollout(undefined, ROLLOUT)).toBe(false);
    });

    it('splits thread ids into pages', () => {
        expect(chunk([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
        expect(chunk([], 2)).toEqual([]);
    });
});
