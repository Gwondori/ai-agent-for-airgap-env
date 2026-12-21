import { describe, expect, it } from 'vitest';

import { cleanupPeriodOf, DEFAULT_CLEANUP_PERIOD_DAYS, isInsideDir, managedSettingsDir, parseLocationRequest, parseSetTimesRequest, projectsDir, resolveClaudeConfigDir, resolveRetention, retentionCandidates } from './service';

describe('resolveClaudeConfigDir', () => {
    it('prefers the official extension setting, then the environment, then the home folder', () => {
        const setting = [{ name: 'OTHER', value: '/x' }, { name: 'CLAUDE_CONFIG_DIR', value: '/data/claude/' }];
        expect(resolveClaudeConfigDir(setting, '/env/claude', '/home/u')).toBe('/data/claude/');
        expect(resolveClaudeConfigDir([], '/env/claude', '/home/u')).toBe('/env/claude');
        expect(resolveClaudeConfigDir(undefined, undefined, '/home/u')).toBe('/home/u/.claude');
    });

    it('ignores values that are not remote absolute paths', () => {
        const windowsValue = [{ name: 'CLAUDE_CONFIG_DIR', value: 'C:\\Users\\U\\.claude' }];
        expect(resolveClaudeConfigDir(windowsValue, '  ', '/home/u')).toBe('/home/u/.claude');
        expect(resolveClaudeConfigDir('not a list', 'relative/dir', '/home/u')).toBe('/home/u/.claude');
    });
});

describe('isInsideDir', () => {
    it('accepts only paths below the folder', () => {
        const projects = projectsDir('/home/u/.claude');
        expect(isInsideDir('/home/u/.claude/projects/-home-u-p/a.jsonl', projects)).toBe(true);
        expect(isInsideDir('/home/u/.claude/projects', projects)).toBe(false);
        expect(isInsideDir('/home/u/.claude/projects/../settings.json', projects)).toBe(false);
        expect(isInsideDir('/home/u/.claude/projects-old/a.jsonl', projects)).toBe(false);
        expect(isInsideDir('/etc/passwd', projects)).toBe(false);
    });
});

describe('parseLocationRequest', () => {
    it('accepts an absolute POSIX path only', () => {
        expect(parseLocationRequest({ projectPath: '/home/u/p' })).toEqual({ projectPath: '/home/u/p' });
        expect(parseLocationRequest({ projectPath: 'p' })).toBeUndefined();
        expect(parseLocationRequest(undefined)).toBeUndefined();
    });
});

describe('parseSetTimesRequest', () => {
    it('accepts a list of absolute paths with finite times', () => {
        expect(parseSetTimesRequest({ files: [{ path: '/a/./b', mtimeMs: 1 }] })).toEqual({ files: [{ path: '/a/b', mtimeMs: 1 }] });
        expect(parseSetTimesRequest({ files: [] })).toEqual({ files: [] });
    });

    it('rejects the whole request when one item is malformed', () => {
        expect(parseSetTimesRequest({ files: [{ path: '/a', mtimeMs: 1 }, { path: 'b', mtimeMs: 2 }] })).toBeUndefined();
        expect(parseSetTimesRequest({ files: [{ path: '/a', mtimeMs: Number.NaN }] })).toBeUndefined();
        expect(parseSetTimesRequest({})).toBeUndefined();
    });
});

describe('retentionCandidates', () => {
    it('lists managed drop-ins last-first, then the managed file, local, project and user settings', () => {
        const candidates = retentionCandidates('/home/u/.claude', '/w/p', '/etc/claude-code', ['10-a.json', 'notes.txt', '20-b.json']);
        expect(candidates).toEqual([
            { source: 'managed', file: '/etc/claude-code/managed-settings.d/20-b.json' },
            { source: 'managed', file: '/etc/claude-code/managed-settings.d/10-a.json' },
            { source: 'managed', file: '/etc/claude-code/managed-settings.json' },
            { source: 'local', file: '/w/p/.claude/settings.local.json' },
            { source: 'project', file: '/w/p/.claude/settings.json' },
            { source: 'user', file: '/home/u/.claude/settings.json' },
        ]);
    });

    it('skips managed files on platforms without a managed folder', () => {
        expect(managedSettingsDir('win32')).toBeUndefined();
        expect(retentionCandidates('/c', '/p', undefined, ['x.json']).map((item) => item.source)).toEqual(['local', 'project', 'user']);
    });
});

describe('cleanupPeriodOf', () => {
    it('reads whole numbers of at least one day', () => {
        expect(cleanupPeriodOf('{"cleanupPeriodDays": 3650}')).toBe(3650);
        expect(cleanupPeriodOf('{"cleanupPeriodDays": 0}')).toBeUndefined();
        expect(cleanupPeriodOf('{"cleanupPeriodDays": 1.5}')).toBeUndefined();
        expect(cleanupPeriodOf('{"cleanupPeriodDays": "90"}')).toBeUndefined();
        expect(cleanupPeriodOf('{"model": "x"}')).toBeUndefined();
        expect(cleanupPeriodOf('not json')).toBeUndefined();
        expect(cleanupPeriodOf('null')).toBeUndefined();
    });
});

describe('resolveRetention', () => {
    const candidates = retentionCandidates('/home/u/.claude', '/w/p', '/etc/claude-code', []);

    it('takes the first candidate that sets a valid value', () => {
        const texts = [undefined, '{"cleanupPeriodDays": 0}', '{"cleanupPeriodDays": 60}', '{"cleanupPeriodDays": 7}'];
        expect(resolveRetention(candidates, texts, '/home/u/.claude')).toEqual({ days: 60, source: 'project', file: '/w/p/.claude/settings.json', userSettingsFile: '/home/u/.claude/settings.json' });
    });

    it('falls back to the CLI default', () => {
        expect(resolveRetention(candidates, candidates.map(() => undefined), '/home/u/.claude')).toEqual({ days: DEFAULT_CLEANUP_PERIOD_DAYS, source: 'default', userSettingsFile: '/home/u/.claude/settings.json' });
    });
});
