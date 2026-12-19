import { describe, expect, it } from 'vitest';

import { isInsideDir, parseLocationRequest, parseSetTimesRequest, projectsDir, resolveClaudeConfigDir } from './service';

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
