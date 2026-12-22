import { describe, expect, it } from 'vitest';

import { isRunningState, parseCommandLine, parsePid, parseProcStat, parsePsLine } from './service';

describe('process table parsing', () => {
    it('reads pids from text', () => {
        expect(parsePid('988881\n')).toBe(988881);
        expect(parsePid('-1')).toBeUndefined();
        expect(parsePid('0')).toBeUndefined();
        expect(parsePid('12 34')).toBeUndefined();
        expect(parsePid('')).toBeUndefined();
        expect(parsePid(undefined)).toBeUndefined();
    });

    it('splits /proc cmdline', () => {
        expect(parseCommandLine('/s/node\0/s/out/server-main.js\0--port=0\0')).toEqual(['/s/node', '/s/out/server-main.js', '--port=0']);
        expect(parseCommandLine('a\0\0b\0')).toEqual(['a', '', 'b']);
        expect(parseCommandLine('')).toEqual([]);
    });

    it('reads state, parent and group from /proc stat even with odd names', () => {
        expect(parseProcStat('1234 (code-abc) S 1200 1200 1200 0 -1 4194560')).toEqual({ state: 'S', parentPid: 1200, groupId: 1200 });
        expect(parseProcStat('77 (a b) (c)) R 1 77 77 0')).toEqual({ state: 'R', parentPid: 1, groupId: 77 });
        expect(parseProcStat('1 (init) S 0 1 1 0')).toEqual({ state: 'S', parentPid: 0, groupId: 1 });
        expect(parseProcStat('2 (init) S 1 0 0 0')).toEqual({ state: 'S', parentPid: 1, groupId: 0 });
        expect(parseProcStat('42 (x)')).toBeUndefined();
        expect(parseProcStat('garbage')).toBeUndefined();
    });

    it('reads ps lines', () => {
        expect(parsePsLine('  812   1   812 Ss+  /bin/sh -c sleep 180')).toEqual({ pid: 812, parentPid: 1, groupId: 812, state: 'S', args: ['/bin/sh', '-c', 'sleep', '180'] });
        expect(parsePsLine('  900   812   812 Z')).toEqual({ pid: 900, parentPid: 812, groupId: 812, state: 'Z', args: [] });
        expect(parsePsLine('      2       1       0 Sl+  /init')).toEqual({ pid: 2, parentPid: 1, groupId: 0, state: 'S', args: ['/init'] });
        expect(parsePsLine('header')).toBeUndefined();
    });

    it('treats zombie and dead processes as stopped', () => {
        expect(isRunningState('S')).toBe(true);
        expect(isRunningState('R')).toBe(true);
        expect(isRunningState('Z')).toBe(false);
        expect(isRunningState('X')).toBe(false);
    });
});
