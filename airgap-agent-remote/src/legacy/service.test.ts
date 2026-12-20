import { describe, expect, it } from 'vitest';

import { classifyServer, isLegacyExecServer, isRunningState, legacyAirlockDir, legacyCodexDir, legacyRunDir, ownerPidOf, parseCommandLine, parsePid, parseStat } from './service';

describe('legacy remote paths', () => {
    it('puts the old Codex data under ~/.airlock/codex', () => {
        expect(legacyAirlockDir('/home/user')).toBe('/home/user/.airlock');
        expect(legacyCodexDir('/home/user')).toBe('/home/user/.airlock/codex');
        expect(legacyRunDir('/home/user')).toBe('/home/user/.airlock/codex/run');
    });
});

describe('pid files', () => {
    it('reads the owner pid from the file name and the server pid from the content', () => {
        expect(ownerPidOf('987238.pid')).toBe(987238);
        expect(ownerPidOf('987238.txt')).toBeUndefined();
        expect(ownerPidOf('abc.pid')).toBeUndefined();
        expect(ownerPidOf('0.pid')).toBeUndefined();
        expect(parsePid('988881\n')).toBe(988881);
        expect(parsePid('-1')).toBeUndefined();
        expect(parsePid('12 34')).toBeUndefined();
        expect(parsePid('')).toBeUndefined();
    });
});

describe('process information', () => {
    it('splits /proc cmdline on NUL', () => {
        expect(parseCommandLine('/a/codex\0exec-server\0--listen\0ws://127.0.0.1:0\0')).toEqual(['/a/codex', 'exec-server', '--listen', 'ws://127.0.0.1:0']);
        expect(parseCommandLine('')).toEqual([]);
    });

    it('reads the state and parent pid even when the process name has spaces and parentheses', () => {
        expect(parseStat('988881 (codex) S 1 988880 987100 0 -1')).toEqual({ state: 'S', parentPid: 1 });
        expect(parseStat('42 (my (odd) name) R 7 42 42 0')).toEqual({ state: 'R', parentPid: 7 });
        expect(parseStat('42 (x)')).toBeUndefined();
        expect(parseStat('garbage')).toBeUndefined();
    });

    it('treats zombie and dead processes as stopped', () => {
        expect(isRunningState('S')).toBe(true);
        expect(isRunningState('R')).toBe(true);
        expect(isRunningState('Z')).toBe(false);
        expect(isRunningState('X')).toBe(false);
    });

    it('recognizes only exec-servers started from the old Codex directory', () => {
        const dir = '/home/user/.airlock/codex';
        expect(isLegacyExecServer([`${dir}/26.1212.32238/linux-x86_64/codex`, 'exec-server', '--listen', 'ws://127.0.0.1:0'], dir)).toBe(true);
        expect(isLegacyExecServer([`${dir}/26.1212.32238/linux-x86_64/codex`, 'app-server'], dir)).toBe(false);
        expect(isLegacyExecServer(['/usr/local/bin/codex', 'exec-server'], dir)).toBe(false);
        expect(isLegacyExecServer([`${dir}-other/codex`, 'exec-server'], dir)).toBe(false);
        expect(isLegacyExecServer([], dir)).toBe(false);
    });
});

describe('classifyServer', () => {
    it('trusts the pid file owner first', () => {
        expect(classifyServer(987238, false, 1)).toBe('orphaned');
        expect(classifyServer(987238, true, 987238)).toBe('inUse');
        // pid 파일의 주인이 끝났으면 부모가 다른 프로세스로 바뀌었어도 주인 없는 서버다.
        expect(classifyServer(987238, false, 5000)).toBe('orphaned');
    });

    it('falls back to the parent pid without a pid file', () => {
        expect(classifyServer(undefined, false, 1)).toBe('orphaned');
        expect(classifyServer(undefined, false, 4321)).toBe('inUse');
        expect(classifyServer(undefined, false, undefined)).toBe('inUse');
    });
});
