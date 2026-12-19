import { describe, expect, it } from 'vitest';

import type { LegacySession, MigrationFile } from './model';
import { buildMigrationPlan, countCwdReferences, isUnchanged, legacySessionDirNames, localProjectDirCandidates, parseLegacySession, projectDirName, remoteProjectDir, rewriteCwd, sameBytes } from './service';

const SHADOW = '/Users/u/Library/Application Support/Code/User/globalStorage/local.airlock/shadows/dce23cdc646c2e1e';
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
        expect(projectDirName(SHADOW)).toBe('-Users-u-Library-Application-Support-Code-User-globalStorage-local-airlock-shadows-dce23cdc646c2e1e');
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
    });

    it('offers each distinct local candidate once', () => {
        expect(localProjectDirCandidates(['/tmp/s/abc', '/private/tmp/s/abc', '/tmp/s/abc'])).toEqual(['-tmp-s-abc', '-private-tmp-s-abc']);
    });
});

describe('legacy session metadata', () => {
    it('picks only session metadata files', () => {
        const names = ['b1.json', 'a1', 'a1.json', 'a1.mcp.json', 'a1.session.json', 'a1.codex.json', 'a1.codex-links', '.json'];
        expect(legacySessionDirNames(names)).toEqual(['a1', 'b1']);
    });

    it('reads the fields needed for migration', () => {
        const text = JSON.stringify({ version: 1, shadowPath: SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: REMOTE, dropAddDirs: [REMOTE], mcpConfigPath: `${SHADOW}.mcp.json` });
        expect(parseLegacySession('dce23cdc646c2e1e', text)).toEqual(SESSION);
    });

    it('rejects broken or incomplete metadata', () => {
        expect(parseLegacySession('x', '{')).toBeUndefined();
        expect(parseLegacySession('x', 'null')).toBeUndefined();
        expect(parseLegacySession('x', JSON.stringify({ shadowPath: SHADOW, remotePath: REMOTE }))).toBeUndefined();
        expect(parseLegacySession('x', JSON.stringify({ shadowPath: '', remoteAuthority: 'a', remotePath: REMOTE }))).toBeUndefined();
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
        expect(countCwdReferences(result.bytes, SHADOW)).toBe(0);
        expect(countCwdReferences(result.bytes, REMOTE)).toBe(3);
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
});

describe('buildMigrationPlan', () => {
    it('counts conversations and bytes', () => {
        const files: MigrationFile[] = [
            { relativePath: 's2.jsonl', size: 10, mtimeMs: 1 },
            { relativePath: 's1/subagents/agent-a.jsonl', size: 5, mtimeMs: 1 },
            { relativePath: 's1.jsonl', size: 20, mtimeMs: 1 },
            { relativePath: 'memory/MEMORY.md', size: 3, mtimeMs: 1 },
        ];
        const plan = buildMigrationPlan(SESSION, '/local/dir', '/home/user/.claude/projects/x', REMOTE, files);
        expect(plan.conversationCount).toBe(2);
        expect(plan.totalBytes).toBe(38);
        expect(plan.files.map((file) => file.relativePath)).toEqual(['memory/MEMORY.md', 's1.jsonl', 's1/subagents/agent-a.jsonl', 's2.jsonl']);
    });
});

describe('verification helpers', () => {
    it('compares uploaded and read-back bytes', () => {
        expect(sameBytes(bytesOf('abc'), bytesOf('abc'))).toBe(true);
        expect(sameBytes(bytesOf('abc'), bytesOf('abd'))).toBe(false);
        expect(sameBytes(bytesOf('abc'), bytesOf('ab'))).toBe(false);
    });

    it('refuses to delete files that changed after reading', () => {
        const before: MigrationFile = { relativePath: 's1.jsonl', size: 10, mtimeMs: 100 };
        expect(isUnchanged(before, { size: 10, mtimeMs: 100 })).toBe(true);
        expect(isUnchanged(before, { size: 11, mtimeMs: 100 })).toBe(false);
        expect(isUnchanged(before, { size: 10, mtimeMs: 101 })).toBe(false);
        expect(isUnchanged(before, undefined)).toBe(false);
    });
});
