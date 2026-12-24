import { posix, win32 } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { LegacySession } from '../../legacy/model';

import type { RolloutHeader } from './model';
import { codexGroupId, compareVersions, groupThreads, isCodexExtensionDirName, isCompressed, isRolloutFileName, localCodexHomes, parseObsolete, parseThreadNames, pickCodexExtension, remoteRolloutPath, rewriteShadowPaths, rolloutVariants, scanHeaderLine, shadowPathToRemote, threadIdFromFileName, uncompressedName } from './service';

const KEY = 'f1c0e01ff8ded69a';
const OTHER_KEY = 'aca85187361fd52b';
const REMOTE = '/home/user/works/cm3588nas-bsp';
const THREAD = '01a16d47-0ecb-79b2-8d0d-fd4ea7e6efcf';
const NAME = `rollout-2026-10-24T18-38-55-${THREAD}.jsonl.zst`;
const WINDOWS_SHADOW = `C:\\Users\\WINS_GWONDORI\\AppData\\Roaming\\Code\\User\\globalStorage\\local.airlock\\shadows\\${KEY}`;
const MAC_SHADOW = `/Users/u/Library/Application Support/Code/User/globalStorage/local.airlock/shadows/${KEY}`;
const START: RolloutHeader = { threadId: undefined, shadowKey: undefined, done: false };

function bytesOf(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function textOf(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes);
}

function worldState(environments: Record<string, unknown>): string {
    return JSON.stringify({ timestamp: 't', type: 'world_state', payload: { full: true, state: { environments: { environments, current_date: '2026-10-24' } } } });
}

describe('local Codex files', () => {
    it('looks in CODEX_HOME and ~/.codex', () => {
        expect(localCodexHomes(undefined, '/Users/u', posix)).toEqual(['/Users/u/.codex']);
        expect(localCodexHomes(' /data/codex ', '/Users/u', posix)).toEqual(['/data/codex', '/Users/u/.codex']);
        expect(localCodexHomes('relative', '/Users/u', posix)).toEqual(['/Users/u/.codex']);
        expect(localCodexHomes('/Users/u/.codex', '/Users/u', posix)).toEqual(['/Users/u/.codex']);
        expect(localCodexHomes(undefined, 'C:\\Users\\me', win32)).toEqual(['C:\\Users\\me\\.codex']);
    });

    it('recognizes conversation files and their thread id', () => {
        expect(isRolloutFileName(NAME)).toBe(true);
        expect(isRolloutFileName(NAME.replace('.zst', ''))).toBe(true);
        expect(isRolloutFileName(`${NAME}.airgap-upload`)).toBe(false);
        expect(isRolloutFileName('session_index.jsonl')).toBe(false);
        expect(threadIdFromFileName(NAME)).toBe(THREAD);
        expect(threadIdFromFileName('notes.txt')).toBeUndefined();
    });

    it('names compressed and plain variants', () => {
        expect(isCompressed(NAME)).toBe(true);
        expect(uncompressedName(`sessions/2026/10/24/${NAME}`)).toBe(`sessions/2026/10/24/${NAME.replace('.zst', '')}`);
        expect(rolloutVariants(`sessions/a/${NAME}`)).toEqual([`sessions/a/${NAME.replace('.zst', '')}`, `sessions/a/${NAME}`]);
        expect(rolloutVariants('sessions/a/rollout-x.jsonl')).toEqual(['sessions/a/rollout-x.jsonl', 'sessions/a/rollout-x.jsonl.zst']);
        expect(remoteRolloutPath('/home/user/.codex', `sessions/2026/10/24/${NAME}`)).toBe(`/home/user/.codex/sessions/2026/10/24/${NAME}`);
    });
});

describe('scanHeaderLine', () => {
    it('reads the thread id and the old Airlock environment from the first world_state', () => {
        let header = scanHeaderLine(JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: REMOTE } }), START);
        header = scanHeaderLine(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }), header);
        expect(header).toEqual({ threadId: THREAD, shadowKey: undefined, done: false });
        header = scanHeaderLine(worldState({ local: {}, [`airlock-${KEY}`]: { cwd: REMOTE } }), header);
        expect(header).toEqual({ threadId: THREAD, shadowKey: KEY, done: true });
        expect(scanHeaderLine(worldState({ [`airlock-${OTHER_KEY}`]: {} }), header)).toBe(header);
    });

    it('treats conversations without an old Airlock environment as not from Airlock', () => {
        expect(scanHeaderLine(worldState({ local: {} }), START)).toEqual({ threadId: undefined, shadowKey: undefined, done: true });
        // The environment ID set by hand during the probe is not a shadow name.
        expect(scanHeaderLine(worldState({ 'airlock-cm3588-airlock-test': {} }), START).shadowKey).toBeUndefined();
        expect(scanHeaderLine(JSON.stringify({ type: 'world_state', payload: {} }), START)).toEqual({ ...START, done: true });
    });

    it('ignores mentions inside messages and broken lines', () => {
        const message = JSON.stringify({ type: 'response_item', payload: { text: `world_state airlock-${KEY}` } });
        expect(scanHeaderLine(message, START)).toBe(START);
        expect(scanHeaderLine('{"type":"world_state"', START)).toBe(START);
    });
});

describe('parseThreadNames', () => {
    it('keeps the latest name per thread and drops cleared names', () => {
        const text = [
            JSON.stringify({ id: 'a', thread_name: 'first', updated_at: '1' }),
            JSON.stringify({ id: 'b', thread_name: 'other', updated_at: '1' }),
            JSON.stringify({ id: 'a', thread_name: 'renamed', updated_at: '2' }),
            JSON.stringify({ id: 'b', thread_name: '', updated_at: '2' }),
            'broken',
            '',
        ].join('\n');
        expect([...parseThreadNames(text)]).toEqual([['a', 'renamed']]);
    });
});

describe('groupThreads', () => {
    it('groups by Codex home and shadow name and attaches the saved session', () => {
        const session: LegacySession = { dirName: KEY, shadowPath: MAC_SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: REMOTE };
        const thread = (relativePath: string, size: number, mtimeMs: number) => ({ threadId: relativePath, file: { relativePath, size, mtimeMs }, name: undefined });
        const groups = groupThreads([
            { codexHome: '/h', shadowKey: KEY, thread: thread('sessions/b', 2, 20) },
            { codexHome: '/h', shadowKey: OTHER_KEY, thread: thread('sessions/c', 4, 5) },
            { codexHome: '/h', shadowKey: KEY, thread: thread('archived_sessions/a', 3, 10) },
        ], [session]);
        expect(groups).toHaveLength(2);
        expect(groups[0]).toMatchObject({ id: codexGroupId('/h', KEY), shadowKey: KEY, session, totalBytes: 5, lastModifiedMs: 20 });
        expect(groups[0].threads.map((item) => item.file.relativePath)).toEqual(['archived_sessions/a', 'sessions/b']);
        expect(groups[1]).toMatchObject({ shadowKey: OTHER_KEY, session: undefined });
        expect(codexGroupId('/h', KEY)).not.toBe(codexGroupId('/other', KEY));
    });
});

describe('shadowPathToRemote', () => {
    it('maps the Windows shadow folder and paths below it', () => {
        expect(shadowPathToRemote(WINDOWS_SHADOW, KEY, REMOTE)).toBe(REMOTE);
        expect(shadowPathToRemote(`${WINDOWS_SHADOW}\\src\\main.c`, KEY, REMOTE)).toBe(`${REMOTE}/src/main.c`);
        expect(shadowPathToRemote(`${WINDOWS_SHADOW}\\`, KEY, REMOTE)).toBe(`${REMOTE}/`);
    });

    it('accepts drive case, forward slashes, short names and long path prefixes', () => {
        expect(shadowPathToRemote(WINDOWS_SHADOW.replace('C:', 'c:'), KEY, REMOTE)).toBe(REMOTE);
        expect(shadowPathToRemote(WINDOWS_SHADOW.replace(/\\/g, '/'), KEY, REMOTE)).toBe(REMOTE);
        expect(shadowPathToRemote(WINDOWS_SHADOW.replace('WINS_GWONDORI', 'WINS_G~1'), KEY, REMOTE)).toBe(REMOTE);
        expect(shadowPathToRemote(`\\\\?\\${WINDOWS_SHADOW}\\a.c`, KEY, REMOTE)).toBe(`${REMOTE}/a.c`);
        expect(shadowPathToRemote(WINDOWS_SHADOW.replace('shadows', 'Shadows'), KEY, REMOTE)).toBe(REMOTE);
    });

    it('maps a macOS shadow folder and keeps the rest as is', () => {
        expect(shadowPathToRemote(MAC_SHADOW, KEY, REMOTE)).toBe(REMOTE);
        expect(shadowPathToRemote(`${MAC_SHADOW}/docs/a b.md`, KEY, REMOTE)).toBe(`${REMOTE}/docs/a b.md`);
    });

    it('leaves other values alone', () => {
        expect(shadowPathToRemote(REMOTE, KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(WINDOWS_SHADOW.replace(KEY, OTHER_KEY), KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(`${WINDOWS_SHADOW}.codex-links\\1\\a.c`, KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(`${WINDOWS_SHADOW}.json`, KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(`cd ${WINDOWS_SHADOW}`, KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(`airlock-${KEY}`, KEY, REMOTE)).toBeUndefined();
        expect(shadowPathToRemote(`line one\n${WINDOWS_SHADOW}`, KEY, REMOTE)).toBeUndefined();
    });
});

describe('rewriteShadowPaths', () => {
    it('rewrites path values in Windows records and keeps every other byte', () => {
        const meta = JSON.stringify({ timestamp: 't', type: 'session_meta', payload: { id: THREAD, cwd: WINDOWS_SHADOW, runtime_workspace_roots: [WINDOWS_SHADOW] } });
        const turn = JSON.stringify({ type: 'turn_context', payload: { cwd: WINDOWS_SHADOW, entries: [{ path: `${WINDOWS_SHADOW}\\out` }], note: `ran in ${WINDOWS_SHADOW}` } });
        const world = worldState({ [`airlock-${KEY}`]: { cwd: REMOTE } });
        const plain = JSON.stringify({ type: 'event_msg', payload: { text: '한글 그대로' } });
        const source = `${meta}\n${plain}\n${world}\n${turn}\n`;
        const result = rewriteShadowPaths(bytesOf(source), KEY, REMOTE);
        expect(result.replaced).toBe(4);
        const lines = textOf(result.bytes).split('\n');
        expect(JSON.parse(lines[0]).payload).toEqual({ id: THREAD, cwd: REMOTE, runtime_workspace_roots: [REMOTE] });
        expect(lines[1]).toBe(plain);
        expect(lines[2]).toBe(world);
        expect(JSON.parse(lines[3]).payload).toEqual({ cwd: REMOTE, entries: [{ path: `${REMOTE}/out` }], note: `ran in ${WINDOWS_SHADOW}` });
        expect(lines[4]).toBe('');
    });

    it('returns the input unchanged when there is nothing to rewrite', () => {
        const source = bytesOf(`${JSON.stringify({ type: 'session_meta', payload: { cwd: REMOTE } })}\n${worldState({ [`airlock-${KEY}`]: { cwd: REMOTE } })}\n`);
        const result = rewriteShadowPaths(source, KEY, REMOTE);
        expect(result.replaced).toBe(0);
        expect(result.bytes).toBe(source);
    });

    it('handles escaped quotes, keys in object names and a last line without a newline', () => {
        const tricky = JSON.stringify({ text: `say "${KEY}"`, [WINDOWS_SHADOW]: 1, cwd: WINDOWS_SHADOW });
        const result = rewriteShadowPaths(bytesOf(`${tricky}\r\n${JSON.stringify({ cwd: WINDOWS_SHADOW })}`), KEY, REMOTE);
        expect(result.replaced).toBe(3);
        const [first, second] = textOf(result.bytes).split('\n');
        expect(first.endsWith('\r')).toBe(true);
        expect(JSON.parse(first)).toEqual({ text: `say "${KEY}"`, [REMOTE]: 1, cwd: REMOTE });
        expect(JSON.parse(second)).toEqual({ cwd: REMOTE });
    });
});

describe('local Codex CLI', () => {
    it('recognizes the official Codex extension folders', () => {
        expect(isCodexExtensionDirName('openai.chatgpt-26.1215.41732-darwin-arm64')).toBe(true);
        expect(isCodexExtensionDirName('OpenAI.ChatGPT-26.1215.41732')).toBe(true);
        expect(isCodexExtensionDirName('openai.codex-audio-26.1215.41732')).toBe(false);
        expect(isCodexExtensionDirName('openai.chatgpt')).toBe(false);
    });

    it('reads the folders VS Code is about to remove', () => {
        expect([...parseObsolete('{"openai.chatgpt-26.1.0-darwin-arm64":true,"other-1.0.0":false}')]).toEqual(['openai.chatgpt-26.1.0-darwin-arm64']);
        expect(parseObsolete(undefined).size).toBe(0);
        expect(parseObsolete('not json').size).toBe(0);
        expect(parseObsolete('["a"]').size).toBe(0);
    });

    it('compares versions part by part as numbers', () => {
        expect(compareVersions('26.1215.41732', '26.999.99999')).toBeGreaterThan(0);
        expect(compareVersions('26.1215.41732', '26.1215.41732')).toBe(0);
        expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
        expect(compareVersions('1.2', '1.2.0')).toBe(0);
        expect(compareVersions('1.2.3-preview', '1.2.4')).toBeLessThan(0);
    });

    it('picks the newest installed extension that VS Code keeps', () => {
        const old = { dirName: 'openai.chatgpt-26.1100.1-darwin-arm64', extensionPath: '/e/old', version: '26.1100.1' };
        const current = { dirName: 'openai.chatgpt-26.1215.41732-darwin-arm64', extensionPath: '/e/current', version: '26.1215.41732' };
        const newer = { dirName: 'openai.chatgpt-26.1300.1-darwin-arm64', extensionPath: '/e/newer', version: '26.1300.1' };
        expect(pickCodexExtension([old, current], new Set())).toBe(current);
        expect(pickCodexExtension([old, newer, current], new Set([newer.dirName]))).toBe(current);
        expect(pickCodexExtension([], new Set())).toBeUndefined();
    });
});
