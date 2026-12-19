import { posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { LegacySession } from '../../legacy/model';

import type { MigrationFile } from './model';
import { collectCwdValues, contentDigest, cwdValuesToRewrite, isSettled, isUnchanged, legacyShadowKey, localClaudeConfigDirs, localProjectDirCandidates, parseFinishedMigrations, projectDirName, recordFinished, remoteFilePath, remoteProjectDir, rewriteCwd, rewriteCwdValues, summarizeConversations, summarizeOutcomes } from './service';

const SHADOW = '/Users/u/Library/Application Support/Code/User/globalStorage/local.airlock/shadows/dce23cdc646c2e1e';
const SHADOW_DIR_NAME = '-Users-u-Library-Application-Support-Code-User-globalStorage-local-airlock-shadows-dce23cdc646c2e1e';
const REMOTE = '/home/user/works/clearfog-bsp';
const SESSION: LegacySession = { dirName: 'dce23cdc646c2e1e', shadowPath: SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: REMOTE };

function bytesOf(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function textOf(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes);
}

describe('projectDirName', () => {
    it('replaces every non-alphanumeric UTF-16 unit with a hyphen', () => {
        expect(projectDirName(SHADOW)).toBe(SHADOW_DIR_NAME);
        expect(projectDirName(REMOTE)).toBe('-home-user-works-clearfog-bsp');
        expect(projectDirName('/tmp/a b.c_d-한글')).toBe('-tmp-a-b-c-d---');
        expect(projectDirName('C:\\Users\\me\\shadows\\abc')).toBe('C--Users-me-shadows-abc');
    });

    it('truncates long paths and appends the path hash like CLI 2.1.352', () => {
        const base = '/private/tmp/claude-501/-Volumes-Storage-01-nWorks-airlock-for-claude-code/ca7d8e45-bd75-4d7f-bf29-52d37c51347f/scratchpad/sanitize/w';
        const longPath = `${base}/${'x'.repeat(120)}/${'y'.repeat(120)}`;
        const name = projectDirName(longPath);
        expect(name).toHaveLength(207);
        expect(name.endsWith('-ogsi83')).toBe(true);
        expect(name.startsWith('-private-tmp-claude-501--Volumes-Storage-01-nWorks-airlock-for-claude-code-')).toBe(true);
    });

    it('keeps names of exactly the maximum length', () => {
        const path = `/${'a'.repeat(199)}`;
        expect(projectDirName(path)).toBe(`-${'a'.repeat(199)}`);
    });
});

describe('project directories', () => {
    it('joins the remote config directory with the projects folder', () => {
        expect(remoteProjectDir('/home/user/.claude', REMOTE)).toBe('/home/user/.claude/projects/-home-user-works-clearfog-bsp');
        expect(remoteFilePath('/r/projects/x', 's1/subagents/a.jsonl')).toBe('/r/projects/x/s1/subagents/a.jsonl');
    });

    it('offers each distinct local candidate once, with both drive letter cases on Windows', () => {
        expect(localProjectDirCandidates(['/tmp/s/abc', '/private/tmp/s/abc', '/tmp/s/abc'])).toEqual(['-tmp-s-abc', '-private-tmp-s-abc']);
        expect(localProjectDirCandidates(['c:\\Users\\U\\shadows\\abc'])).toEqual(['c--Users-U-shadows-abc', 'C--Users-U-shadows-abc']);
    });

    it('reads the shadow name from an old conversation folder name', () => {
        expect(legacyShadowKey(SHADOW_DIR_NAME)).toBe('dce23cdc646c2e1e');
        expect(legacyShadowKey('C--Users-U-AppData-Local-Temp-Home-airlock-shadows-0123456789abcdef')).toBe('0123456789abcdef');
        expect(legacyShadowKey('-home-user-works-clearfog-bsp')).toBeUndefined();
        expect(legacyShadowKey('-x-shadows-0123456789ABCDEF')).toBeUndefined();
        expect(legacyShadowKey('-x-shadows-0123456789abcdef-old')).toBeUndefined();
    });

    it('lists the local CLI config folders to search', () => {
        expect(localClaudeConfigDirs(undefined, undefined, '/Users/u', posix)).toEqual(['/Users/u/.claude']);
        expect(localClaudeConfigDirs('/data/claude', '/Users/u/.claude', '/Users/u', posix)).toEqual(['/data/claude', '/Users/u/.claude']);
        expect(localClaudeConfigDirs('relative', ' ', '/Users/u', posix)).toEqual(['/Users/u/.claude']);
        expect(localClaudeConfigDirs(undefined, 'D:\\claude', 'C:\\Users\\U', win32)).toEqual(['D:\\claude', 'C:\\Users\\U\\.claude']);
    });
});

describe('summarizeConversations', () => {
    it('counts conversations, bytes and the latest change', () => {
        const files: MigrationFile[] = [
            { relativePath: 's2.jsonl', size: 10, mtimeMs: 5 },
            { relativePath: 's1/subagents/agent-a.jsonl', size: 5, mtimeMs: 9 },
            { relativePath: 's1.jsonl', size: 20, mtimeMs: 7 },
            { relativePath: 'memory/MEMORY.md', size: 3, mtimeMs: 1 },
        ];
        const summary = summarizeConversations('/local/dir', 'dce23cdc646c2e1e', SESSION, files);
        expect(summary.conversationCount).toBe(2);
        expect(summary.totalBytes).toBe(38);
        expect(summary.lastModifiedMs).toBe(9);
        expect(summary.files.map((file) => file.relativePath)).toEqual(['memory/MEMORY.md', 's1.jsonl', 's1/subagents/agent-a.jsonl', 's2.jsonl']);
    });

    it('reports an empty folder as nothing to move', () => {
        const summary = summarizeConversations('/local/dir', 'k', undefined, []);
        expect(summary.conversationCount).toBe(0);
        expect(summary.lastModifiedMs).toBe(0);
    });
});

describe('cwd values', () => {
    it('collects each distinct cwd value, nested ones included', () => {
        const lines = [
            JSON.stringify({ cwd: SHADOW, message: { content: 'say "cwd":"not a value' } }),
            JSON.stringify({ toolUseResult: { cwd: `${SHADOW}/sub` }, cwd: SHADOW }),
            JSON.stringify({ cwd: 'C:\\Users\\U\\shadows\\abc' }),
        ].join('\n');
        expect(collectCwdValues(bytesOf(lines))).toEqual([SHADOW, `${SHADOW}/sub`, 'C:\\Users\\U\\shadows\\abc']);
    });

    it('skips a value that never closes on its line', () => {
        expect(collectCwdValues(bytesOf('{"cwd":"/a\n"}\n{"cwd":"/b"}'))).toEqual(['/b']);
    });

    it('picks the values that made this conversation folder', () => {
        const windowsShadow = 'c:\\Users\\U\\shadows\\abc';
        const recorded = 'C:\\Users\\U\\shadows\\abc';
        const values = [recorded, `${recorded}\\sub`, '/elsewhere'];
        expect(cwdValuesToRewrite(values, projectDirName(recorded), windowsShadow)).toEqual([recorded]);
        expect(cwdValuesToRewrite([SHADOW, '/other'], 'unrelated-name', SHADOW)).toEqual([SHADOW]);
    });
});

describe('rewriteCwd', () => {
    it('replaces top-level and nested cwd values and keeps everything else byte for byte', () => {
        const lines = [
            JSON.stringify({ type: 'user', message: { content: '한글 내용' }, cwd: SHADOW, sessionId: 's1' }),
            JSON.stringify({ type: 'assistant', toolUseResult: { cwd: SHADOW }, cwd: SHADOW }),
            JSON.stringify({ type: 'summary', text: `path ${SHADOW}/a.c` }),
            '',
        ].join('\n');
        const result = rewriteCwd(bytesOf(lines), SHADOW, REMOTE);
        expect(result.replaced).toBe(3);
        expect(textOf(result.bytes)).toBe(lines.split(`"cwd":${JSON.stringify(SHADOW)}`).join(`"cwd":${JSON.stringify(REMOTE)}`));
        expect(collectCwdValues(result.bytes)).toEqual([REMOTE]);
        expect(textOf(result.bytes)).toContain(`path ${SHADOW}/a.c`);
    });

    it('matches Windows paths in their JSON-escaped form', () => {
        const windowsShadow = 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\local.airlock\\shadows\\abc';
        const line = `${JSON.stringify({ cwd: windowsShadow, n: 1 })}\r\n`;
        const result = rewriteCwd(bytesOf(line), windowsShadow, REMOTE);
        expect(result.replaced).toBe(1);
        expect(textOf(result.bytes)).toBe(`{"cwd":"${REMOTE}","n":1}\r\n`);
    });

    it('does not touch a different path that shares the prefix', () => {
        const line = JSON.stringify({ cwd: `${SHADOW}/sub` });
        const input = bytesOf(line);
        const result = rewriteCwd(input, SHADOW, REMOTE);
        expect(result.replaced).toBe(0);
        expect(result.bytes).toBe(input);
    });

    it('leaves non-text bytes alone when nothing matches', () => {
        const input = Uint8Array.from([0xff, 0xfe, 0x00, 0x22, 0x63]);
        expect(rewriteCwd(input, SHADOW, REMOTE).bytes).toBe(input);
    });

    it('rewrites several spellings of the same folder at once', () => {
        const lines = `${JSON.stringify({ cwd: 'c:\\s\\abc' })}\n${JSON.stringify({ cwd: 'C:\\s\\abc' })}\n`;
        const result = rewriteCwdValues(bytesOf(lines), ['c:\\s\\abc', 'C:\\s\\abc'], REMOTE);
        expect(result.replaced).toBe(2);
        expect(collectCwdValues(result.bytes)).toEqual([REMOTE]);
    });
});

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

    it('treats a folder holding only deliberately kept files as settled', () => {
        const conversations = summarizeConversations('/l', 'k', undefined, [{ relativePath: 'memory/MEMORY.md', size: 1, mtimeMs: 1 }]);
        const finished = { localDir: '/l', finishedAt: 1, kept: ['memory/MEMORY.md'] };
        expect(isSettled(conversations, finished)).toBe(true);
        expect(isSettled(conversations, undefined)).toBe(false);
        const grown = summarizeConversations('/l', 'k', undefined, [...conversations.files, { relativePath: 'new.jsonl', size: 1, mtimeMs: 2 }]);
        expect(isSettled(grown, finished)).toBe(false);
    });

    it('reads and updates the finished list', () => {
        const text = JSON.stringify({ version: 1, finished: [{ localDir: '/a', finishedAt: 1, kept: [] }, { localDir: 2 }, null] });
        const list = parseFinishedMigrations(text);
        expect(list).toEqual([{ localDir: '/a', finishedAt: 1, kept: [] }]);
        expect(recordFinished(list, { localDir: '/a', finishedAt: 2, kept: ['x'] })).toEqual([{ localDir: '/a', finishedAt: 2, kept: ['x'] }]);
        expect(parseFinishedMigrations('not json')).toEqual([]);
    });
});
