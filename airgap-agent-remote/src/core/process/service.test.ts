import { describe, expect, it } from 'vitest';

import { parseCommandLine, parseProcStat, parsePsLine } from './service';

describe('process table parsing', () => {
    it('splits /proc cmdline', () => {
        expect(parseCommandLine('/s/node\0/s/out/server-main.js\0--port=0\0')).toEqual(['/s/node', '/s/out/server-main.js', '--port=0']);
        expect(parseCommandLine('a\0\0b\0')).toEqual(['a', '', 'b']);
        expect(parseCommandLine('')).toEqual([]);
    });

    it('reads parent and group from /proc stat even with odd names', () => {
        expect(parseProcStat('1234 (code-abc) S 1200 1200 1200 0 -1 4194560')).toEqual({ parentPid: 1200, groupId: 1200 });
        expect(parseProcStat('77 (a b) (c)) R 1 77 77 0')).toEqual({ parentPid: 1, groupId: 77 });
        expect(parseProcStat('1 (init) S 0 1 1 0')).toEqual({ parentPid: 0, groupId: 1 });
        expect(parseProcStat('garbage')).toBeUndefined();
    });

    it('reads ps lines', () => {
        expect(parsePsLine('  812   1   812 /bin/sh -c sleep 180')).toEqual({ pid: 812, parentPid: 1, groupId: 812, args: ['/bin/sh', '-c', 'sleep', '180'] });
        expect(parsePsLine('header')).toBeUndefined();
    });
});
