import { describe, expect, it } from 'vitest';

import type { InstallRun, OfficialAgent } from './model';
import { installedVersion, missingAgents, officialExtension, officialItems, withNotUsed } from './service';

const INSTALLED = [{ id: 'Anthropic.Claude-Code', version: '2.1.357' }, { id: 'ms-python.python', version: '1.0.0' }];

describe('installedVersion', () => {
    it('finds the version whatever the case of the ID', () => {
        expect(installedVersion(INSTALLED, 'anthropic.claude-code')).toBe('2.1.357');
        expect(installedVersion(INSTALLED, 'openai.chatgpt')).toBeUndefined();
    });
});

describe('missingAgents', () => {
    it('lists the given agents whose extension is not on the remote host', () => {
        expect(missingAgents(INSTALLED, ['claude', 'codex'])).toEqual(['codex']);
        expect(missingAgents(INSTALLED, ['claude'])).toEqual([]);
        expect(missingAgents([], ['codex'])).toEqual(['codex']);
    });
});

describe('officialExtension', () => {
    it('knows the extension of each agent', () => {
        expect(officialExtension('claude')?.id).toBe('anthropic.claude-code');
        expect(officialExtension('codex')?.id).toBe('openai.chatgpt');
    });
});

describe('officialItems', () => {
    it('lists Claude Code then Codex with the installed version', () => {
        const items = officialItems(INSTALLED, new Map(), []);
        expect(items.map((item) => [item.agent, item.name, item.version, item.installing, item.error, item.notUsed])).toEqual([
            ['claude', 'Claude Code', '2.1.357', false, undefined, false],
            ['codex', 'Codex', undefined, false, undefined, false],
        ]);
    });

    it('marks the extensions the user does not use, whatever the case of the ID', () => {
        expect(officialItems([], new Map(), ['OpenAI.ChatGPT']).map((item) => item.notUsed)).toEqual([false, true]);
    });

    it('shows an install in progress and the last failure', () => {
        const runs = new Map<OfficialAgent, InstallRun>([['codex', { installing: false, error: 'offline' }]]);
        expect(officialItems([], runs, [])[1]).toMatchObject({ installing: false, error: 'offline' });
        runs.set('codex', { installing: true, error: undefined });
        expect(officialItems([], runs, [])[1]).toMatchObject({ installing: true, error: undefined });
    });

    it('hides an old failure once the extension is installed', () => {
        const runs = new Map<OfficialAgent, InstallRun>([['claude', { installing: false, error: 'offline' }]]);
        expect(officialItems(INSTALLED, runs, [])[0].error).toBeUndefined();
    });
});

describe('withNotUsed', () => {
    it('adds and removes an ID once, ignoring case', () => {
        const added = withNotUsed([], 'OpenAI.ChatGPT', true);
        expect(added).toEqual(['openai.chatgpt']);
        expect(withNotUsed(added, 'openai.chatgpt', true)).toBe(added);
        expect(withNotUsed(['OpenAI.ChatGPT', 'x'], 'openai.chatgpt', false)).toEqual(['x']);
        const none: string[] = [];
        expect(withNotUsed(none, 'openai.chatgpt', false)).toBe(none);
    });
});
