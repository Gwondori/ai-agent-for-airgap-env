import { posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { MigrationFile } from './model';
import { backupSegments, contentDigest, isSettled, isUnchanged, lockName, numberedFileName, parseFinishedMigrations, recordFinished, resolveBackupFolder, safeNameSegment, summarizeOutcomes } from './service';

function bytesOf(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

describe('verification and results', () => {
    it('compares uploaded and read-back content by digest', () => {
        expect(contentDigest(bytesOf('abc'))).toBe(contentDigest(Buffer.from('abc')));
        expect(contentDigest(bytesOf('abc'))).not.toBe(contentDigest(bytesOf('abd')));
    });

    it('refuses to delete files that changed after reading', () => {
        const before: MigrationFile = { relativePath: 's1.jsonl', size: 10, mtimeMs: 100 };
        expect(isUnchanged(before, { size: 10, mtimeMs: 100 })).toBe(true);
        expect(isUnchanged(before, { size: 11, mtimeMs: 100 })).toBe(false);
        expect(isUnchanged(before, { size: 10, mtimeMs: 101 })).toBe(false);
        expect(isUnchanged(before, undefined)).toBe(false);
    });

    it('summarizes file outcomes', () => {
        const result = summarizeOutcomes([
            { relativePath: 'a.jsonl', outcome: 'moved' },
            { relativePath: 'b.jsonl', outcome: 'present' },
            { relativePath: 'memory/MEMORY.md', outcome: 'conflict' },
            { relativePath: 'c.jsonl', outcome: 'changed' },
            { relativePath: 'd.jsonl', outcome: 'failed' },
        ]);
        expect(result).toEqual({ moved: 2, kept: ['memory/MEMORY.md', 'c.jsonl'], failed: ['d.jsonl'] });
    });

    it('treats a group holding only deliberately kept files as settled', () => {
        const files = [{ relativePath: 'memory/MEMORY.md' }];
        const finished = { id: '/l', finishedAt: 1, kept: ['memory/MEMORY.md'] };
        expect(isSettled(files, finished)).toBe(true);
        expect(isSettled(files, undefined)).toBe(false);
        expect(isSettled([], finished)).toBe(false);
        expect(isSettled([...files, { relativePath: 'new.jsonl' }], finished)).toBe(false);
    });

    it('names locks by a short hash of the group', () => {
        expect(lockName('/a')).toMatch(/^[0-9a-f]{16}$/);
        expect(lockName('/a')).not.toBe(lockName('/b'));
    });
});

describe('finished list', () => {
    it('reads and updates the finished list', () => {
        const text = JSON.stringify({ version: 1, finished: [{ id: '/a', finishedAt: 1, kept: [] }, { id: 2 }, null] });
        const list = parseFinishedMigrations(text);
        expect(list).toEqual([{ id: '/a', finishedAt: 1, kept: [] }]);
        expect(recordFinished(list, { id: '/a', finishedAt: 2, kept: ['x'] })).toEqual([{ id: '/a', finishedAt: 2, kept: ['x'] }]);
        expect(parseFinishedMigrations('not json')).toEqual([]);
    });

    it('reads entries written before the field was renamed', () => {
        const text = JSON.stringify({ version: 1, finished: [{ localDir: '/old', finishedAt: 3, kept: ['k'] }] });
        expect(parseFinishedMigrations(text)).toEqual([{ id: '/old', finishedAt: 3, kept: ['k'] }]);
    });
});

describe('backup locations', () => {
    it('makes names usable on every OS', () => {
        expect(safeNameSegment('cm3588-local')).toBe('cm3588-local');
        expect(safeNameSegment('a:b*c?')).toBe('a_b_c_');
        expect(safeNameSegment('dir. ')).toBe('dir_');
        expect(safeNameSegment('CON')).toBe('CON_');
        expect(safeNameSegment('nul.txt')).toBe('nul.txt_');
        expect(safeNameSegment('..')).toBe('_');
        expect(safeNameSegment('')).toBe('_');
    });

    it('places each agent under the host and the remote path', () => {
        expect(backupSegments('user@host', '/home/u/works/clearfog-bsp', 'claude')).toEqual(['user@host', 'home', 'u', 'works', 'clearfog-bsp', 'claude']);
        expect(backupSegments('h (wsl)', '/', 'codex')).toEqual(['h (wsl)', 'codex']);
    });

    it('numbers a second copy before the extension', () => {
        expect(numberedFileName('a.jsonl', 1, posix)).toBe('a.1.jsonl');
        expect(numberedFileName('rollout-x.jsonl.zst', 2, posix)).toBe('rollout-x.jsonl.2.zst');
        expect(numberedFileName('README', 1, win32)).toBe('README.1');
    });

    it('reads the backup folder setting', () => {
        expect(resolveBackupFolder('', '/Users/u', posix)).toBeUndefined();
        expect(resolveBackupFolder(undefined, '/Users/u', posix)).toBeUndefined();
        expect(resolveBackupFolder('~/Backups/chats', '/Users/u', posix)).toBe('/Users/u/Backups/chats');
        expect(resolveBackupFolder(' /data/b/ ', '/Users/u', posix)).toBe('/data/b/');
        expect(resolveBackupFolder('relative/b', '/Users/u', posix)).toBeUndefined();
        expect(resolveBackupFolder('~\\Backups', 'C:\\Users\\u', win32)).toBe('C:\\Users\\u\\Backups');
        expect(resolveBackupFolder('D:\\Chat Backup', 'C:\\Users\\u', win32)).toBe('D:\\Chat Backup');
        expect(resolveBackupFolder('D:relative', 'C:\\Users\\u', win32)).toBeUndefined();
    });
});
