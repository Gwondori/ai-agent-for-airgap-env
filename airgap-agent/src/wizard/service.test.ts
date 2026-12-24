import { describe, expect, it } from 'vitest';

import type { LegacyStatus, RemoteLegacyStatus } from '../legacy/model';
import { legacyShadowDirName } from '../legacy/service';
import type { InstallRun, OfficialAgent, OfficialStatus } from '../official/model';
import { officialItems } from '../official/service';
import type { RelayStatus } from '../relay/model';

import type { ConversationInput, WizardInput } from './model';
import { agentsWaitingForExtension, buildWizardView, folderLabel, moveTargetHere, formatBytes, formatDate, groupByFolder, hasWorkOnlyHere, isNewRun, isOpenInput, matchPendingMove, needsAttention, parsePendingMove, parseWizardRequest, pendingChats, retentionWarning, shouldResetShownMarker, statusSummary } from './service';

const CLEAN: LegacyStatus = {
    installed: [],
    removedInThisWindow: false,
    removeFailed: [],
    blocked: false,
    settings: { cleaned: [], failed: [], previousCliPaths: [], cameBack: false, cleanedInThisWindow: false },
    remote: undefined,
};
const REMOTE_LEFTOVERS: RemoteLegacyStatus = {
    host: 'cm3588-ext',
    extensions: [{ id: 'local.airlock-remote', version: '0.1.2' }],
    data: { path: '/home/u/.airlock/codex', exists: true, bytes: 1536 * 1024 * 1024, inUse: 0, orphaned: 1 },
    cleaning: false,
    cleaned: false,
    error: undefined,
};
const ORIGIN = { authority: 'ssh-remote+cm3588-local', path: '/home/u/works/clearfog-bsp' };
const FOLDER = legacyShadowDirName(ORIGIN.authority, ORIGIN.path);
const OTHER_ORIGIN = { authority: 'ssh-remote+cm3588-local', path: '/home/u/works/cm3588nas-bsp' };

function conversation(overrides: Partial<ConversationInput> = {}): ConversationInput {
    return { id: '/l/a', agent: 'claude', shadowKey: FOLDER, origin: ORIGIN, chats: 3, bytes: 2048, lastModifiedMs: Date.UTC(2026, 10, 1), settled: false, run: undefined, ...overrides };
}

function codexChats(overrides: Partial<ConversationInput> = {}): ConversationInput {
    return conversation({ id: `codex:${FOLDER}:/Users/u/.codex`, agent: 'codex', chats: 2, bytes: 4096, lastModifiedMs: Date.UTC(2026, 10, 2), ...overrides });
}

const NO_RELAY: RelayStatus = { state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, busy: false, internet: 'unknown', declined: false, addedDomains: [], blocked: [] };

function relayStatus(overrides: Partial<RelayStatus> = {}): RelayStatus {
    return { ...NO_RELAY, host: 'cm3588-local', ...overrides };
}

const UNKNOWN_OFFICIAL: OfficialStatus = { known: false, host: undefined, error: undefined, items: [] };

/** Official extensions installed on the remote host (ID -> version) and the remote state built from install attempts in this window. */
function officialStatus(installed: Record<string, string>, runs: [OfficialAgent, InstallRun][] = [], notUsed: string[] = []): OfficialStatus {
    return { known: true, host: 'cm3588-local', error: undefined, items: officialItems(Object.entries(installed).map(([id, version]) => ({ id, version })), new Map(runs), notUsed) };
}

/** Both official extensions on the remote host, as in a finished setup. */
const BOTH_INSTALLED = officialStatus({ 'anthropic.claude-code': '2.1.357', 'openai.chatgpt': '26.1218.51550' });

function input(overrides: Partial<WizardInput> = {}): WizardInput {
    return { legacy: CLEAN, legacyWorkspace: undefined, remoteFolders: [], conversations: [], official: UNKNOWN_OFFICIAL, relay: NO_RELAY, missingFolders: [], keptLocal: [], ...overrides };
}

describe('buildWizardView', () => {
    it('asks to remove the old Airlock first and holds the other steps', () => {
        const legacy: LegacyStatus = { ...CLEAN, installed: [{ id: 'local.airlock', version: '0.1.2' }], blocked: true };
        const view = buildWizardView(input({ legacy, remoteFolders: [ORIGIN], conversations: [conversation()] }));
        expect(view.legacy).toMatchObject({ state: 'action', extensions: ['local.airlock 0.1.2'] });
        expect(view.settings.state).toBe('waiting');
        expect(view.reload.state).toBe('waiting');
        expect(view.conversations).toMatchObject({ state: 'waiting', blocked: true });
        expect(view.conversations.items[0].actions).toEqual([]);
        expect(view.complete).toBe(false);
    });

    it('asks to reload after the old Airlock was removed in this window', () => {
        const legacy: LegacyStatus = { ...CLEAN, removedInThisWindow: true, blocked: true };
        const view = buildWizardView(input({ legacy }));
        expect(view.legacy.state).toBe('done');
        expect(view.reload).toEqual({ state: 'action', reopenFolder: undefined });
        expect(view.conversations.blocked).toBe(true);
    });

    it('reopens the remote folder of an old Airlock workspace', () => {
        const view = buildWizardView(input({ legacyWorkspace: ORIGIN }));
        expect(view.reload).toEqual({ state: 'action', reopenFolder: 'cm3588-local:/home/u/works/clearfog-bsp' });
    });

    it('reports cleaned settings and asks to reload once', () => {
        const legacy: LegacyStatus = { ...CLEAN, settings: { ...CLEAN.settings, cleaned: ['claudeCode.claudeProcessWrapper'], previousCliPaths: ['/usr/local/bin/claude'], cleanedInThisWindow: true } };
        const view = buildWizardView(input({ legacy }));
        expect(view.settings).toEqual({ state: 'done', cleaned: ['claudeCode.claudeProcessWrapper'], failed: [], previousCliPaths: ['/usr/local/bin/claude'] });
        expect(view.reload.state).toBe('action');
    });

    it('warns when the settings came back from another window', () => {
        const legacy: LegacyStatus = { ...CLEAN, settings: { ...CLEAN.settings, cameBack: true } };
        const view = buildWizardView(input({ legacy }));
        expect(view.legacy).toMatchObject({ state: 'warning', otherWindows: true });
        expect(statusSummary(view)?.warning).toBe(true);
    });

    it('offers to move here when this window is the original remote folder', () => {
        const view = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+CM3588-local', path: ORIGIN.path }], conversations: [conversation()] }));
        expect(view.conversations.state).toBe('action');
        expect(view.conversations.items[0]).toMatchObject({ id: FOLDER, host: 'cm3588-local', remotePath: ORIGIN.path, actions: ['moveHere'] });
        expect(view.conversations.items[0].sources).toEqual([{ id: '/l/a', agent: 'claude', chats: 3, size: '2.0 KB', lastUsed: '2026-11-01', status: 'pending', percent: undefined, message: undefined, missingExtension: false, waitsForExtension: false }]);
    });

    it('offers to open the folder in this window from a local window or another host, or to use another alias of the same path', () => {
        const away = buildWizardView(input({ conversations: [conversation()] }));
        expect(away.conversations.items[0].actions).toEqual(['openAndMove']);
        const otherHost = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+cm3588-ext', path: '/home/u/elsewhere' }], conversations: [conversation()] }));
        expect(otherHost.conversations.items[0].actions).toEqual(['openAndMove']);
        const alias = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+cm3588-ext', path: ORIGIN.path }], conversations: [conversation()] }));
        expect(alias.conversations.items[0]).toMatchObject({ actions: ['moveToThisHost', 'openAndMove'], thisHost: 'cm3588-ext' });
    });

    it('moves from this window when the folder is on the same host but not open here', () => {
        const view = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+CM3588-local', path: '/home/u/elsewhere' }], conversations: [conversation()] }));
        expect(view.conversations.items[0]).toMatchObject({ host: 'cm3588-local', remotePath: ORIGIN.path, actions: ['moveOnThisHost'], thisHost: undefined });
        expect(hasWorkOnlyHere(view)).toBe(true);
    });

    it('recognizes chats without session details by the folder hash', () => {
        const orphan = conversation({ origin: undefined });
        const away = buildWizardView(input({ conversations: [orphan] }));
        expect(away.conversations.items[0]).toMatchObject({ host: undefined, actions: [] });
        expect(away.conversations.items[0].message).toContain('unknown');
        const here = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [orphan] }));
        expect(here.conversations.items[0]).toMatchObject({ host: 'cm3588-local', remotePath: ORIGIN.path, actions: ['moveHere'], message: undefined });
    });

    it('hides settled folders unless they were handled in this window', () => {
        expect(buildWizardView(input({ conversations: [conversation({ settled: true })] })).conversations.items).toEqual([]);
        const view = buildWizardView(input({ conversations: [conversation({ settled: true, run: { status: 'kept' } })] }));
        expect(view.conversations.items[0]).toMatchObject({ actions: [] });
        expect(view.conversations.items[0].sources[0].status).toBe('kept');
        expect(view.conversations.items[0].sources[0].message).toContain('stayed on this computer');
    });

    it('lets a failed move be retried and finishes when everything moved', () => {
        const failed = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation({ run: { status: 'failed', message: 'boom' } })] }));
        expect(failed.conversations.state).toBe('warning');
        expect(failed.conversations.items[0].actions).toEqual(['moveHere']);
        expect(failed.conversations.items[0].sources[0].message).toBe('boom');
        const moved = buildWizardView(input({ conversations: [conversation({ run: { status: 'moved', percent: 100 } })], official: BOTH_INSTALLED }));
        expect(moved.conversations.state).toBe('done');
        expect(moved.complete).toBe(true);
    });
});

describe('a folder that is missing on this host', () => {
    it('finds the folder the chats move to without changing the window', () => {
        const item = { shadowKey: FOLDER, origin: ORIGIN };
        expect(moveTargetHere(item, [ORIGIN])).toEqual(ORIGIN);
        expect(moveTargetHere(item, [{ authority: ORIGIN.authority, path: '/home/u/other' }])).toEqual(ORIGIN);
        const alias = { authority: 'ssh-remote+cm3588-ext', path: ORIGIN.path };
        expect(moveTargetHere(item, [alias])).toEqual(alias);
        expect(moveTargetHere(item, [{ authority: 'ssh-remote+far', path: '/x' }])).toBeUndefined();
    });

    it('explains it on the card and offers to move anyway or keep the chats here', () => {
        const here = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation(), codexChats()], missingFolders: [FOLDER], official: BOTH_INSTALLED }));
        expect(here.conversations.items[0]).toMatchObject({ missingOn: 'cm3588-local', kept: false, actions: ['moveHere', 'keepLocal'] });
        expect(here.conversations.state).toBe('action');
        expect(needsAttention(here)).toBe(true);
        expect(hasWorkOnlyHere(here)).toBe(true);
        const onThisHost = buildWizardView(input({ remoteFolders: [{ authority: ORIGIN.authority, path: '/home/u/other' }], conversations: [conversation()], missingFolders: [FOLDER] }));
        expect(onThisHost.conversations.items[0]).toMatchObject({ missingOn: 'cm3588-local', actions: ['moveOnThisHost', 'keepLocal'] });
    });

    it('leaves a folder on another host to the window that opens it', () => {
        const view = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+far', path: '/x' }], conversations: [conversation()], missingFolders: [FOLDER] }));
        expect(view.conversations.items[0]).toMatchObject({ missingOn: undefined, actions: ['openAndMove'] });
    });

    it('stops asking once the chats are kept on this computer, but can still move them', () => {
        const kept = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation(), codexChats({ run: { status: 'failed', message: 'boom' } })], missingFolders: [FOLDER], keptLocal: [FOLDER], official: BOTH_INSTALLED }));
        const item = kept.conversations.items[0];
        expect(item).toMatchObject({ kept: true, missingOn: 'cm3588-local', actions: ['moveHere'] });
        expect(item.sources.map((source) => [source.status, source.message])).toEqual([['left', undefined], ['left', undefined]]);
        expect(kept.conversations.state).toBe('done');
        expect(kept.complete).toBe(true);
        expect(needsAttention(kept)).toBe(false);
        expect(hasWorkOnlyHere(kept)).toBe(false);
        expect(statusSummary(kept)).toBeUndefined();
        const moving = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation({ run: { status: 'moving', percent: 10 } })], keptLocal: [FOLDER] }));
        expect(moving.conversations.items[0]).toMatchObject({ kept: false, actions: [] });
        expect(moving.conversations.items[0].sources[0].status).toBe('moving');
    });
});

describe('Claude Code and Codex chats of one folder', () => {
    it('shows both agents in one item, Claude Code first, with one set of buttons', () => {
        const view = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [codexChats(), conversation()] }));
        expect(view.conversations.items).toHaveLength(1);
        const item = view.conversations.items[0];
        expect(item.actions).toEqual(['moveHere']);
        expect(item.sources.map((source) => [source.agent, source.chats, source.status])).toEqual([['claude', 3, 'pending'], ['codex', 2, 'pending']]);
        expect(pendingChats(view)).toBe(5);
    });

    it('keeps folders apart', () => {
        const other = codexChats({ shadowKey: legacyShadowDirName(OTHER_ORIGIN.authority, OTHER_ORIGIN.path), origin: OTHER_ORIGIN });
        const view = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation(), other] }));
        expect(view.conversations.items.map((item) => [item.remotePath, item.actions])).toEqual([[ORIGIN.path, ['moveHere']], [OTHER_ORIGIN.path, ['moveOnThisHost']]]);
    });

    it('offers to move what is left, such as Codex chats that failed after Claude Code moved', () => {
        const view = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation({ run: { status: 'moved', percent: 100 } }), codexChats({ run: { status: 'failed', message: 'Codex is not installed on the remote host.' } })] }));
        expect(view.conversations.state).toBe('warning');
        expect(view.conversations.items[0].actions).toEqual(['moveHere']);
        expect(pendingChats(view)).toBe(2);
    });

    it('hides the buttons while one of them is moving or opening elsewhere', () => {
        const moving = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation({ run: { status: 'moving', percent: 10 } }), codexChats()] }));
        expect(moving.conversations.items[0].actions).toEqual([]);
        expect(moving.conversations.state).toBe('action');
        const opening = buildWizardView(input({ conversations: [conversation({ run: { status: 'opening' } }), codexChats({ run: { status: 'opening' } })] }));
        expect(opening.conversations.items[0].actions).toEqual([]);
    });

    it('does not switch this window to another folder while a move runs here, and offers nothing once it is leaving', () => {
        const elsewhere = { authority: 'ssh-remote+cm3588-ext', path: '/home/u/far' };
        const far = codexChats({ id: 'far', shadowKey: legacyShadowDirName(elsewhere.authority, elsewhere.path), origin: elsewhere });
        const near = codexChats({ id: 'near', shadowKey: legacyShadowDirName(OTHER_ORIGIN.authority, OTHER_ORIGIN.path), origin: OTHER_ORIGIN });
        const moving = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation({ run: { status: 'moving', percent: 5 } }), near, far] }));
        expect(moving.conversations.items.map((item) => item.actions)).toEqual([[], ['moveOnThisHost'], []]);
        const leaving = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation(), near, { ...far, run: { status: 'opening' } }] }));
        expect(leaving.conversations.items.map((item) => item.actions)).toEqual([[], [], []]);
    });

    it('takes the origin from any agent and recognizes unknown folders by hash', () => {
        const view = buildWizardView(input({ conversations: [conversation({ origin: undefined }), codexChats()] }));
        expect(view.conversations.items[0]).toMatchObject({ host: 'cm3588-local', actions: ['openAndMove'], message: undefined });
    });

    it('groups inputs by folder and tells which are left to move', () => {
        const groups = groupByFolder([conversation(), codexChats({ shadowKey: 'x' }), codexChats()]);
        expect([...groups.keys()]).toEqual([FOLDER, 'x']);
        expect(groups.get(FOLDER)?.map((item) => item.agent)).toEqual(['claude', 'codex']);
        expect(isOpenInput(conversation())).toBe(true);
        expect(isOpenInput(conversation({ run: { status: 'failed' } }))).toBe(true);
        expect(isOpenInput(conversation({ run: { status: 'moved' } }))).toBe(false);
        expect(isOpenInput(conversation({ settled: true }))).toBe(false);
    });
});

describe('installing Claude Code and Codex on the remote host', () => {
    const CLAUDE_ONLY = { 'anthropic.claude-code': '2.1.357' };
    const BOTH = { ...CLAUDE_ONLY, 'openai.chatgpt': '26.1218.51550' };

    it('is always shown: checking until the remote host answers, then why a check failed', () => {
        const checking = buildWizardView(input());
        expect(checking.official).toEqual({ state: 'waiting', host: undefined, blocked: false, checking: true, message: undefined, items: [] });
        expect(checking.complete).toBe(false);
        expect(needsAttention(checking)).toBe(false);
        expect(statusSummary(checking)).toBeUndefined();
        const failed = buildWizardView(input({ official: { ...UNKNOWN_OFFICIAL, host: 'cm3588-local', error: 'Reload the window.' } }));
        expect(failed.official).toMatchObject({ state: 'warning', host: 'cm3588-local', checking: false, message: 'Reload the window.', items: [] });
        expect(failed.complete).toBe(false);
    });

    it('asks to install what is missing, opens the page and shows it in the status bar', () => {
        const view = buildWizardView(input({ official: officialStatus({}) }));
        expect(view.official).toMatchObject({ state: 'action', host: 'cm3588-local', blocked: false });
        expect(view.official?.items.map((item) => [item.agent, item.needed, item.canInstall, item.canDecline])).toEqual([['claude', true, true, true], ['codex', true, true, true]]);
        expect(view.complete).toBe(false);
        expect(needsAttention(view)).toBe(true);
        expect(hasWorkOnlyHere(view)).toBe(true);
        expect(statusSummary(view)).toEqual({ text: '$(extensions) Install Claude Code and Codex', tooltip: 'Claude Code and Codex are not installed on cm3588-local. Click to open the setup.', warning: true });
    });

    it('is done once both are installed', () => {
        const view = buildWizardView(input({ official: officialStatus(BOTH) }));
        expect(view.official?.state).toBe('done');
        expect(view.official?.items.map((item) => [item.version, item.needed, item.canInstall, item.canDecline])).toEqual([['2.1.357', false, false, false], ['26.1218.51550', false, false, false]]);
        expect(needsAttention(view)).toBe(false);
        expect(statusSummary(view)).toBeUndefined();
    });

    it('stops asking for an extension the user does not use, but still offers to install it', () => {
        const view = buildWizardView(input({ official: officialStatus(CLAUDE_ONLY, [], ['openai.chatgpt']) }));
        expect(view.official?.state).toBe('optional');
        expect(view.official?.items[1]).toMatchObject({ notUsed: true, needed: false, canInstall: true, canDecline: false });
        expect(view.complete).toBe(true);
        expect(needsAttention(view)).toBe(false);
        expect(statusSummary(view)).toBeUndefined();
    });

    it('marks chats that can move to this host and keeps asking while they wait, even for an extension not used', () => {
        const view = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation(), codexChats()], official: officialStatus(CLAUDE_ONLY, [], ['openai.chatgpt']) }));
        expect(view.official?.state).toBe('action');
        expect(view.official?.items[1]).toMatchObject({ chatsWaiting: true, needed: true, canInstall: true, canDecline: false });
        expect(view.conversations.items[0].sources.map((source) => [source.agent, source.missingExtension, source.waitsForExtension])).toEqual([['claude', false, false], ['codex', true, true]]);
        expect(view.conversations.items[0].actions).toEqual(['moveHere']);
    });

    it('offers no move while only Codex chats remain and Codex is missing on this host', () => {
        const stopped = codexChats({ run: { status: 'failed', message: 'Codex is not installed on the remote host.' } });
        for (const folders of [[ORIGIN], [{ authority: ORIGIN.authority, path: '/other' }], [{ authority: 'ssh-remote+cm3588-ext', path: ORIGIN.path }]]) {
            const view = buildWizardView(input({ remoteFolders: folders, conversations: [conversation({ run: { status: 'moved', percent: 100 } }), stopped], official: officialStatus(CLAUDE_ONLY) }));
            const codex = view.conversations.items[0].sources[1];
            expect(codex).toMatchObject({ status: 'failed', missingExtension: true, waitsForExtension: true, message: undefined });
            expect(view.conversations.items[0].actions.filter((action) => action !== 'openAndMove')).toEqual([]);
            expect(view.official.items[1]).toMatchObject({ chatsWaiting: true, needed: true, canInstall: true });
            expect(statusSummary(view)?.text).toBe('$(extensions) Install Codex');
            expect(needsAttention(view)).toBe(true);
            expect(hasWorkOnlyHere(view)).toBe(true);
        }
        const installed = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [stopped], official: officialStatus(BOTH) }));
        expect(installed.conversations.items[0].sources[0]).toMatchObject({ missingExtension: false, waitsForExtension: false, message: 'Codex is not installed on the remote host.' });
        expect(installed.conversations.items[0].actions).toEqual(['moveHere']);
    });

    it('lists the agents whose chats wait for their extension', () => {
        expect(agentsWaitingForExtension([])).toEqual(['codex']);
        expect(agentsWaitingForExtension([{ id: 'OpenAI.ChatGPT', version: '26.1218.51550' }])).toEqual([]);
    });

    it('does not mark chats that have to be moved from another window or are already moved', () => {
        const elsewhere = buildWizardView(input({ remoteFolders: [{ authority: 'ssh-remote+other', path: '/w' }], conversations: [codexChats()], official: officialStatus({}) }));
        expect(elsewhere.conversations.items[0].sources[0].missingExtension).toBe(false);
        expect(elsewhere.official?.items[1].chatsWaiting).toBe(false);
        const moved = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [codexChats({ run: { status: 'moved', percent: 100 } })], official: officialStatus({}) }));
        expect(moved.conversations.items[0].sources[0].missingExtension).toBe(false);
    });

    it('waits behind the old Airlock', () => {
        const legacy: LegacyStatus = { ...CLEAN, installed: [{ id: 'local.airlock', version: '0.1.2' }], blocked: true };
        const view = buildWizardView(input({ legacy, remoteFolders: [ORIGIN], conversations: [codexChats()], official: officialStatus({}) }));
        expect(view.official).toMatchObject({ state: 'waiting', blocked: true });
        expect(view.official?.items.every((item) => !item.canInstall && !item.canDecline && !item.needed)).toBe(true);
        expect(view.conversations.items[0].sources[0].missingExtension).toBe(false);
    });

    it('shows an install in progress in the step and the status bar, and a failure as a warning', () => {
        const installing = buildWizardView(input({ official: officialStatus(CLAUDE_ONLY, [['codex', { installing: true, error: undefined }]]) }));
        expect(installing.official?.state).toBe('action');
        expect(installing.official?.items[1]).toMatchObject({ installing: true, canInstall: false, canDecline: false });
        expect(statusSummary(installing)).toMatchObject({ text: '$(sync~spin) Installing Codex', warning: false });
        const failed = buildWizardView(input({ official: officialStatus(CLAUDE_ONLY, [['codex', { installing: false, error: 'offline' }]]) }));
        expect(failed.official?.state).toBe('warning');
        expect(failed.official?.items[1]).toMatchObject({ error: 'offline', canInstall: true });
        expect(failed.complete).toBe(false);
    });

    it('lets a relay that has to be turned on come first in the status bar', () => {
        const view = buildWizardView(input({ official: officialStatus({}), relay: relayStatus({ state: 'off', internet: 'blocked' }) }));
        expect(statusSummary(view)?.text).toBe('$(radio-tower) Turn on relay');
    });

    it('accepts install requests for known agents only', () => {
        expect(parseWizardRequest({ type: 'installOfficial', agent: 'codex' })).toEqual({ type: 'installOfficial', agent: 'codex' });
        expect(parseWizardRequest({ type: 'declineOfficial', agent: 'claude' })).toEqual({ type: 'declineOfficial', agent: 'claude' });
        expect(parseWizardRequest({ type: 'installOfficial', agent: 'copilot' })).toBeUndefined();
        expect(parseWizardRequest({ type: 'declineOfficial' })).toBeUndefined();
    });
});

describe('cleaning up the old Airlock on the remote host', () => {
    it('stays hidden in local windows and when nothing is left', () => {
        expect(buildWizardView(input()).remoteLegacy).toBeUndefined();
        const nothing: RemoteLegacyStatus = { ...REMOTE_LEFTOVERS, extensions: [], data: { ...REMOTE_LEFTOVERS.data!, exists: false, bytes: 0, orphaned: 0 } };
        expect(buildWizardView(input({ legacy: { ...CLEAN, remote: nothing } })).remoteLegacy).toBeUndefined();
    });

    it('lists what is left, opens the page and shows it in the status bar', () => {
        const view = buildWizardView(input({ legacy: { ...CLEAN, remote: REMOTE_LEFTOVERS } }));
        expect(view.remoteLegacy).toMatchObject({ state: 'action', host: 'cm3588-ext', extensions: ['local.airlock-remote 0.1.2'], dataPath: '/home/u/.airlock/codex', dataSize: '1.5 GB', orphaned: 1, inUse: false, busy: false });
        expect(view.complete).toBe(false);
        expect(needsAttention(view)).toBe(true);
        expect(statusSummary(view)?.text).toBe('$(trash) Old Airlock on cm3588-ext');
    });

    it('warns instead of nagging while another computer still uses it', () => {
        const remote: RemoteLegacyStatus = { ...REMOTE_LEFTOVERS, data: { ...REMOTE_LEFTOVERS.data!, inUse: 1 } };
        const view = buildWizardView(input({ legacy: { ...CLEAN, remote } }));
        expect(view.remoteLegacy).toMatchObject({ state: 'warning', inUse: true });
        expect(needsAttention(view)).toBe(false);
    });

    it('shows the result after cleaning up in this window', () => {
        const cleaned: RemoteLegacyStatus = { ...REMOTE_LEFTOVERS, extensions: [], data: { ...REMOTE_LEFTOVERS.data!, exists: false, bytes: 0, orphaned: 0 }, cleaned: true };
        const view = buildWizardView(input({ legacy: { ...CLEAN, remote: cleaned }, official: BOTH_INSTALLED }));
        expect(view.remoteLegacy).toMatchObject({ state: 'done', dataPath: undefined, extensions: [] });
        expect(view.complete).toBe(true);
        const failed: RemoteLegacyStatus = { ...REMOTE_LEFTOVERS, error: 'Could not stop an old Codex server (process 7).' };
        expect(buildWizardView(input({ legacy: { ...CLEAN, remote: failed } })).remoteLegacy).toMatchObject({ state: 'warning', message: 'Could not stop an old Codex server (process 7).' });
    });
});

describe('work that only this window can do', () => {
    it('counts chats that can be moved into this window and remote clean-up, not moves that need another window', () => {
        expect(hasWorkOnlyHere(buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation()] })))).toBe(true);
        const otherAlias = { authority: 'ssh-remote+cm3588-ext', path: ORIGIN.path };
        expect(hasWorkOnlyHere(buildWizardView(input({ remoteFolders: [otherAlias], conversations: [conversation()] })))).toBe(true);
        expect(hasWorkOnlyHere(buildWizardView(input({ conversations: [conversation()] })))).toBe(false);
        expect(hasWorkOnlyHere(buildWizardView(input({ legacy: { ...CLEAN, remote: REMOTE_LEFTOVERS } })))).toBe(true);
        expect(hasWorkOnlyHere(buildWizardView(input()))).toBe(false);
    });
});

describe('status bar and attention', () => {
    it('counts the chats left to move', () => {
        const view = buildWizardView(input({ conversations: [conversation(), conversation({ id: '/l/b', chats: 1, run: { status: 'failed' } }), conversation({ id: '/l/c', run: { status: 'moved' } })] }));
        expect(pendingChats(view)).toBe(4);
        expect(statusSummary(view)?.text).toBe('$(cloud-upload) 4 chats to move');
        expect(needsAttention(view)).toBe(true);
    });

    it('stays quiet when nothing is left', () => {
        const view = buildWizardView(input({ official: BOTH_INSTALLED }));
        expect(statusSummary(view)).toBeUndefined();
        expect(needsAttention(view)).toBe(false);
        expect(view.complete).toBe(true);
    });

    it('shows progress while moving', () => {
        const view = buildWizardView(input({ conversations: [conversation({ run: { status: 'moving', percent: 40 } })] }));
        expect(statusSummary(view)?.text).toBe('$(sync~spin) Moving chats');
        expect(view.conversations.items[0].sources[0].percent).toBe(40);
    });
});

describe('formatting', () => {
    it('formats sizes and dates', () => {
        expect(formatBytes(512)).toBe('512 B');
        expect(formatBytes(145_123_456)).toBe('138.4 MB');
        expect(formatDate(Date.UTC(2026, 11, 19, 23, 0))).toBe('2026-12-19');
        expect(formatDate(0)).toBe('');
        expect(folderLabel(ORIGIN)).toBe('cm3588-local:/home/u/works/clearfog-bsp');
    });
});

describe('parseWizardRequest', () => {
    it('accepts known requests only', () => {
        expect(parseWizardRequest({ type: 'ready' })).toEqual({ type: 'ready' });
        expect(parseWizardRequest({ type: 'cleanRemote', path: '/etc' })).toEqual({ type: 'cleanRemote' });
        expect(parseWizardRequest({ type: 'move', id: '/l/a', action: 'openAndMove' })).toEqual({ type: 'move', id: '/l/a', action: 'openAndMove' });
        expect(parseWizardRequest({ type: 'move', id: '/l/a', action: 'moveOnThisHost' })).toEqual({ type: 'move', id: '/l/a', action: 'moveOnThisHost' });
        expect(parseWizardRequest({ type: 'move', id: '/l/a', action: 'keepLocal' })).toEqual({ type: 'move', id: '/l/a', action: 'keepLocal' });
        expect(parseWizardRequest({ type: 'move', id: '/l/a', action: 'deleteAll' })).toBeUndefined();
        expect(parseWizardRequest({ type: 'move', action: 'moveHere' })).toBeUndefined();
        expect(parseWizardRequest({ type: 'eval' })).toBeUndefined();
        expect(parseWizardRequest(null)).toBeUndefined();
    });
});

describe('once per VS Code run', () => {
    it('starts a new run when no other window is alive', () => {
        expect(isNewRun([], 1000, 180)).toBe(true);
        expect(isNewRun([500], 1000, 180)).toBe(true);
        expect(isNewRun([900], 1000, 180)).toBe(false);
    });

    it('resets the marker of a window that is gone, and keeps one a live window has just written', () => {
        expect(shouldResetShownMarker('old-window', [])).toBe(true);
        expect(shouldResetShownMarker('', [])).toBe(true);
        expect(shouldResetShownMarker('restored-window', ['restored-window'])).toBe(false);
        expect(shouldResetShownMarker(undefined, [])).toBe(false);
    });
});

describe('pending move', () => {
    const pending = { id: '/l/a', folder: ORIGIN, requestedAt: 1000 };

    it('is taken by the window that opened that folder while it is fresh', () => {
        expect(matchPendingMove(pending, [ORIGIN], 2000, 600_000)).toEqual(ORIGIN);
        expect(matchPendingMove(pending, [{ authority: 'ssh-remote+other', path: ORIGIN.path }], 2000, 600_000)).toBeUndefined();
        expect(matchPendingMove(pending, [ORIGIN], 1000 + 600_001, 600_000)).toBeUndefined();
        expect(matchPendingMove(undefined, [ORIGIN], 2000, 600_000)).toBeUndefined();
    });

    it('parses the request file', () => {
        expect(parsePendingMove(JSON.stringify(pending))).toEqual(pending);
        expect(parsePendingMove('{"id":"/l/a"}')).toBeUndefined();
        expect(parsePendingMove('nope')).toBeUndefined();
    });
});

describe('retentionWarning', () => {
    const base = { userSettingsFile: '/home/u/.claude/settings.json' };

    it('points to the user settings file when the default period applies', () => {
        const warning = retentionWarning({ retention: { ...base, days: 30, source: 'default' }, expired: 3, total: 10 }, 'h');
        expect(warning.message).toBe('Claude Code on h deletes chats that have not been used for 30 days.');
        expect(warning.detail).toContain('3 of the 10 chats you are moving were last used more than 30 days ago');
        expect(warning.detail).toContain('cleanupPeriodDays is not set');
        expect(warning.settingsFile).toBe('/home/u/.claude/settings.json');
    });

    it('points to the file that set the period', () => {
        const warning = retentionWarning({ retention: { ...base, days: 7, source: 'project', file: '/w/p/.claude/settings.json' }, expired: 1, total: 1 }, 'h');
        expect(warning.detail).toContain('1 of the 1 chats you are moving was last used');
        expect(warning.detail).toContain('delete it the next time');
        expect(warning.settingsFile).toBe('/w/p/.claude/settings.json');
    });

    it('offers no settings file for an administrator policy', () => {
        const warning = retentionWarning({ retention: { ...base, days: 14, source: 'managed', file: '/etc/claude-code/managed-settings.json' }, expired: 2, total: 5 }, 'h');
        expect(warning.settingsFile).toBeUndefined();
        expect(warning.detail).toContain('only your administrator can change it');
    });
});

describe('internet relay step', () => {
    it('is hidden outside Remote-SSH windows', () => {
        expect(buildWizardView(input()).relay).toBeUndefined();
    });

    it('requires the relay when the remote host has no internet', () => {
        const blocked = buildWizardView(input({ relay: relayStatus({ state: 'off', internet: 'blocked' }) }));
        expect(blocked.relay).toMatchObject({ state: 'action', pending: true, internet: 'blocked', actions: ['turnOn', 'decline'] });
        expect(needsAttention(blocked)).toBe(true);
        expect(hasWorkOnlyHere(blocked)).toBe(true);
        expect(blocked.complete).toBe(false);
        expect(statusSummary(blocked)).toMatchObject({ text: '$(radio-tower) Turn on relay', warning: true });
    });

    it('keeps the relay optional when it is not needed or declined', () => {
        for (const relay of [relayStatus({ state: 'off', internet: 'direct' }), relayStatus({ state: 'off', internet: 'proxy' }), relayStatus({ state: 'off' }), relayStatus({ state: 'off', internet: 'blocked', declined: true })]) {
            const view = buildWizardView(input({ relay, official: BOTH_INSTALLED }));
            expect(view.relay).toMatchObject({ state: 'optional', pending: false, actions: ['turnOn'] });
            expect(needsAttention(view)).toBe(false);
            expect(view.complete).toBe(true);
            expect(statusSummary(view)).toBeUndefined();
        }
    });

    it('asks for a restart and reports conflicts', () => {
        const restart = buildWizardView(input({ relay: relayStatus({ state: 'restart', port: 21000 }) }));
        expect(restart.relay).toMatchObject({ state: 'action', pending: true, actions: ['restart', 'turnOff'] });
        expect(statusSummary(restart)).toMatchObject({ text: '$(radio-tower) Restart for relay', warning: true });
        const conflict = buildWizardView(input({ relay: relayStatus({ state: 'conflict', port: 21000 }) }));
        expect(conflict.relay).toMatchObject({ state: 'warning', pending: true, actions: ['newPort', 'turnOff'] });
    });

    it('shows a running relay without asking for anything', () => {
        const on = buildWizardView(input({ relay: relayStatus({ state: 'on', port: 21000, proxy: 'standby' }) }));
        expect(on.relay).toMatchObject({ state: 'done', pending: false, standby: true, actions: ['editDomains', 'turnOff'] });
        expect(needsAttention(on)).toBe(false);
        expect(statusSummary(on)).toMatchObject({ text: '$(radio-tower) Relay', warning: false });
        const busy = buildWizardView(input({ relay: relayStatus({ state: 'on', busy: true }) }));
        expect(busy.relay?.actions).toEqual([]);
    });

    it('keeps other work ahead of the relay in the status bar', () => {
        const view = buildWizardView(input({ remoteFolders: [ORIGIN], conversations: [conversation()], relay: relayStatus({ state: 'on' }) }));
        expect(statusSummary(view)?.text).toBe('$(cloud-upload) 3 chats to move');
    });

    it('accepts only known relay requests', () => {
        expect(parseWizardRequest({ type: 'relay', action: 'turnOn' })).toEqual({ type: 'relay', action: 'turnOn' });
        expect(parseWizardRequest({ type: 'relay', action: 'decline' })).toEqual({ type: 'relay', action: 'decline' });
        expect(parseWizardRequest({ type: 'relay', action: 'format' })).toBeUndefined();
        expect(parseWizardRequest({ type: 'relayDomain', domain: 'mcp.example.com' })).toEqual({ type: 'relayDomain', domain: 'mcp.example.com' });
        expect(parseWizardRequest({ type: 'relayDomain', domain: '' })).toBeUndefined();
        expect(parseWizardRequest({ type: 'relayDomain', domain: 7 })).toBeUndefined();
        expect(parseWizardRequest({ type: 'relayDomain', domain: 'a'.repeat(300) })).toBeUndefined();
    });

    it('shows the relay list and the unreachable domains while the relay is on', () => {
        const blocked = [{ host: 'mcp.example.com', port: 443, domain: 'mcp.example.com', relayable: true }];
        const on = buildWizardView(input({ relay: relayStatus({ state: 'on', addedDomains: ['git.example.com'], blocked }) }));
        expect(on.relay?.builtInDomains).toContain('api.anthropic.com');
        expect(on.relay?.addedDomains).toEqual(['git.example.com']);
        expect(on.relay?.blocked).toEqual([{ domain: 'mcp.example.com', relayable: true }]);
        expect(on.relay?.state).toBe('done');
        expect(needsAttention(on)).toBe(false);
        const off = buildWizardView(input({ relay: relayStatus({ state: 'off', blocked }) }));
        expect(off.relay?.blocked).toEqual([]);
    });
});
