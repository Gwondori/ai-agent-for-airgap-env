import { describe, expect, it } from 'vitest';

import { countLines, DEFAULT_PLACEHOLDER_LINES, hintsFromGrepOutput, hintsFromPaths, MAX_HINTS_PER_CALL, MAX_PLACEHOLDER_LINES, PLACEHOLDER_PREFIX, placeholderRelativePath, placeholderText } from './service';

const ROOT = '/home/user/proj';

describe('placeholderRelativePath', () => {
    it('maps files inside the remote project to shadow relative paths', () => {
        expect(placeholderRelativePath('/home/user/proj/README.md', ROOT)).toBe('README.md');
        expect(placeholderRelativePath('/home/user/proj/src/../docs/a.md', ROOT)).toBe('docs/a.md');
    });

    it('skips the project root, files outside it and reserved shadow entries', () => {
        expect(placeholderRelativePath(ROOT, ROOT)).toBeUndefined();
        expect(placeholderRelativePath('/etc/hosts', ROOT)).toBeUndefined();
        expect(placeholderRelativePath('/home/user/project2/a.c', ROOT)).toBeUndefined();
        expect(placeholderRelativePath('/home/user/proj/CLAUDE.md', ROOT)).toBeUndefined();
        expect(placeholderRelativePath('/home/user/proj/.claude/settings.json', ROOT)).toBeUndefined();
        expect(placeholderRelativePath('/home/user/proj/.mcp.json', ROOT)).toBeUndefined();
    });

    it('keeps nested files whose names only look reserved', () => {
        expect(placeholderRelativePath('/home/user/proj/docs/CLAUDE.md', ROOT)).toBe('docs/CLAUDE.md');
        expect(placeholderRelativePath('/home/user/proj/..hidden', ROOT)).toBe('..hidden');
    });
});

describe('countLines', () => {
    it('counts lines with and without a trailing newline', () => {
        expect(countLines('')).toBe(0);
        expect(countLines('a')).toBe(1);
        expect(countLines('a\nb\n')).toBe(2);
        expect(countLines('a\r\nb')).toBe(2);
    });
});

describe('placeholderText', () => {
    it('starts with a note and keeps enough lines for line links', () => {
        const text = placeholderText('/home/user/proj/a.c', 3);
        expect(text.startsWith(`${PLACEHOLDER_PREFIX} /home/user/proj/a.c.`)).toBe(true);
        expect(countLines(text)).toBe(DEFAULT_PLACEHOLDER_LINES);
        expect(countLines(placeholderText('/home/user/proj/big.c', 50_000))).toBe(50_000);
        expect(countLines(placeholderText('/home/user/proj/huge.c', 10_000_000))).toBe(MAX_PLACEHOLDER_LINES);
    });

    it('leaves instruction files empty so that they never add instructions', () => {
        expect(placeholderText('/home/user/proj/AGENTS.md', 10)).toBe('');
        expect(placeholderText('/home/user/proj/docs/CLAUDE.md', 10)).toBe('');
    });
});

describe('hints from search results', () => {
    it('limits Glob paths per call', () => {
        const paths = Array.from({ length: MAX_HINTS_PER_CALL + 1 }, (_, index) => `/p/${index}`);
        expect(hintsFromPaths(paths)).toHaveLength(MAX_HINTS_PER_CALL);
    });

    it('reads matched lines from content output and skips context lines', () => {
        expect(hintsFromGrepOutput(['/p/a.c:10:int x;', '/p/a.c-11-context', '/p/a.c:40:x++;', '--', '/p/e.c-3-ctx'], 'content')).toEqual([{ path: '/p/a.c', lines: 40 }]);
    });

    it('reads paths from count and files_with_matches output', () => {
        expect(hintsFromGrepOutput(['/p/b:c.h:3', '/p/d.c:1'], 'count')).toEqual([{ path: '/p/b:c.h', lines: undefined }, { path: '/p/d.c', lines: undefined }]);
        expect(hintsFromGrepOutput(['/p/d.c', 'relative/ignored.c'], 'files_with_matches')).toEqual([{ path: '/p/d.c', lines: undefined }]);
    });
});
