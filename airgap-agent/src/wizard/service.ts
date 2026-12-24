/**
 * Setup page logic. Built only from pure functions so it can be tested without vscode.
 *
 * Handles view state computation, webview request validation, status bar text, and deciding whether to show the page automatically.
 * The page is shown automatically once per VS Code session. A session starts when the first window with this extension enabled appears while no other such window exists.
 * If there is something only that window can do (conversations to move to that remote folder, old Airlock cleanup on that remote host), the page is shown once more in that window.
 */

import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

import type { RetentionCheck } from '../claude-code/migration/model';
import { hostLabel, sameRemoteFolder, sameRemoteHost } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import { legacyShadowDirName } from '../legacy/service';
import type { OfficialStatus } from '../official/model';
import { missingAgents } from '../official/service';
import type { RelayState, RelayStatus } from '../relay/model';
import { BUILT_IN_RELAY_DOMAINS } from '../relay/service';

import type { AgentConversationsView, AgentKind, ConversationAction, ConversationInput, ConversationStatus, ConversationView, ConversationsStepView, LegacyStepView, OfficialRowView, OfficialStepView, PendingMove, RelayAction, RelayStepView, ReloadStepView, RemoteLegacyStepView, SettingsStepView, StatusSummary, StepState, WizardInput, WizardRequest, WizardView } from './model';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const BYTE_STEP = 1024;
const DATE_LENGTH = 'YYYY-MM-DD'.length;
const ACTIONS: readonly ConversationAction[] = ['moveHere', 'moveOnThisHost', 'moveToThisHost', 'openAndMove', 'keepLocal'];
/** Conversation history states counted as pending tasks. */
const OPEN_STATUSES: readonly ConversationStatus[] = ['pending', 'failed'];
/** Conversation history states in progress. The folder's buttons are hidden meanwhile. */
const BUSY_STATUSES: readonly ConversationStatus[] = ['opening', 'moving'];
/** Order in which agents are shown within a folder. */
const AGENT_ORDER: readonly AgentKind[] = ['claude', 'codex'];
/** Agent names accepted from webview requests. */
const AGENT_NAMES: readonly AgentKind[] = ['claude', 'codex'];
/**
 * Agents whose conversations can be moved only after their official extension is on the remote host: Codex lists the moved chats with the CLI in its extension.
 * Claude Code conversations are plain files and can be moved first.
 */
const MOVE_NEEDS_EXTENSION: readonly AgentKind[] = ['codex'];
const KEPT_MESSAGE = 'Some files stayed on this computer because the remote host already has different files with the same names.';
/** Example value suggested when telling the user to extend the retention period. Same as the value that tells the CLI to keep conversations long (about 10 years). */
const SUGGESTED_RETENTION_DAYS = 3650;
/** Buttons shown per relay state. The first is the primary action. */
const RELAY_ACTIONS: Record<RelayState, RelayAction[]> = {
    unsupported: [],
    off: ['turnOn'],
    overridden: ['turnOff'],
    restart: ['restart', 'turnOff'],
    connecting: [],
    on: ['editDomains', 'turnOff'],
    conflict: ['newPort', 'turnOff'],
    error: ['turnOff'],
};
const RELAY_STEP_STATES: Record<RelayState, StepState> = {
    unsupported: 'optional',
    off: 'optional',
    overridden: 'done',
    restart: 'action',
    connecting: 'waiting',
    on: 'done',
    conflict: 'warning',
    error: 'warning',
};
const RELAY_ACTION_NAMES: readonly RelayAction[] = ['turnOn', 'turnOff', 'restart', 'newPort', 'editDomains', 'decline'];
/** Buttons when recommending the relay for an air-gapped host. */
const RELAY_REQUIRED_ACTIONS: RelayAction[] = ['turnOn', 'decline'];
/** Maximum length of the domain text sent by the webview (253 chars for a DNS name plus brackets and `:port`). */
const MAX_DOMAIN_TEXT = 262;
const UNKNOWN_ORIGIN_MESSAGE = 'The remote folder these chats came from is unknown. Open that folder in a window and they are recognized there.';

/** Human-readable size. */
export function formatBytes(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= BYTE_STEP && unit < BYTE_UNITS.length - 1) {
        value /= BYTE_STEP;
        unit += 1;
    }
    return unit === 0 ? `${value} ${BYTE_UNITS[unit]}` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

/** Date (YYYY-MM-DD, UTC). Empty string if there is no time. */
export function formatDate(ms: number): string {
    return ms > 0 ? new Date(ms).toISOString().slice(0, DATE_LENGTH) : '';
}

/** Remote folder name in the form `host:path`. */
export function folderLabel(folder: RemoteFolder): string {
    return `${hostLabel(folder.authority)}:${folder.path}`;
}

function legacyStep(input: WizardInput): LegacyStepView {
    const { installed, removeFailed, settings } = input.legacy;
    let state: StepState = 'done';
    if (installed.length > 0) {
        state = 'action';
    } else if (settings.cameBack) {
        state = 'warning';
    }
    return { state, extensions: installed.map((extension) => `${extension.id} ${extension.version}`), removeFailed, otherWindows: settings.cameBack };
}

function settingsStep(input: WizardInput): SettingsStepView {
    const { blocked, settings } = input.legacy;
    let state: StepState = 'done';
    if (blocked) {
        // In a window where the old extension is running, it reverts the change even if removed, so cleanup happens after the window is reopened.
        state = 'waiting';
    } else if (settings.failed.length > 0) {
        state = 'warning';
    }
    return { state, cleaned: settings.cleaned, failed: settings.failed, previousCliPaths: settings.previousCliPaths };
}

function reloadStep(input: WizardInput): ReloadStepView {
    const { installed, blocked, removedInThisWindow, settings } = input.legacy;
    if (installed.length > 0) {
        return { state: 'waiting', reopenFolder: undefined };
    }
    if (input.legacyWorkspace) {
        return { state: 'action', reopenFolder: folderLabel(input.legacyWorkspace) };
    }
    const needed = blocked || removedInThisWindow || settings.cleanedInThisWindow;
    return { state: needed ? 'action' : 'done', reopenFolder: undefined };
}

/** Remote folder to move conversation history to. origin is absent if the original location is unknown. */
type ConversationOrigin = Pick<ConversationInput, 'shadowKey' | 'origin'>;

/** The folder if the history came from the same place as one of this window's remote folders. If the original location is unknown, looks it up by shadow name (hash). */
export function folderHere<T extends RemoteFolder>(item: ConversationOrigin, folders: T[]): T | undefined {
    const origin = item.origin;
    if (origin) {
        return folders.find((folder) => sameRemoteFolder(folder, origin));
    }
    return folders.find((folder) => legacyShadowDirName(folder.authority, folder.path) === item.shadowKey);
}

/** Folder of this window opened with the same connection name as the original remote folder. If present, the move can run from this window without opening the original folder. */
export function folderOnThisHost<T extends RemoteFolder>(origin: RemoteFolder | undefined, folders: T[]): T | undefined {
    return origin ? folders.find((folder) => sameRemoteHost(folder, origin)) : undefined;
}

/** Folder of this window that opens the same path under a different connection name. Happens when the same server is used through several aliases. */
export function sameFolderOtherHost<T extends RemoteFolder>(item: ConversationOrigin, folders: T[]): T | undefined {
    const origin = item.origin;
    return origin ? folders.find((folder) => folder.path === origin.path && !sameRemoteFolder(folder, origin)) : undefined;
}

/**
 * Folder on this window's host that a remote folder's chats move to without changing the window's folder: the folder itself, the same path on a host with
 * the same connection name, or the same path opened under another connection name. undefined if they can be moved only by opening the folder on another host.
 */
export function moveTargetHere(item: ConversationOrigin, folders: RemoteFolder[]): RemoteFolder | undefined {
    const here = folderHere(item, folders);
    if (here) {
        return here;
    }
    const host = folderOnThisHost(item.origin, folders);
    if (host && item.origin) {
        return { authority: host.authority, path: item.origin.path };
    }
    return sameFolderOtherHost(item, folders);
}

function inputStatus(item: ConversationInput): ConversationStatus {
    return item.run?.status ?? (item.settled ? 'kept' : 'pending');
}

/** Whether the group has not been moved yet or failed. These are what the folder's button moves. */
export function isOpenInput(item: ConversationInput): boolean {
    return OPEN_STATUSES.includes(inputStatus(item));
}

/**
 * reachable means the group can be moved to this window's remote host; missingHere is an agent whose official extension is missing on that host.
 * kept means the user keeps the folder's chats on this computer, so a group not moved yet is shown as left.
 * A group that waits for its extension shows only the install hint, not the message of an earlier attempt that stopped for the same reason.
 */
function sourceView(item: ConversationInput, reachable: boolean, missingHere: readonly AgentKind[], kept: boolean): AgentConversationsView {
    const base = inputStatus(item);
    const left = kept && OPEN_STATUSES.includes(base);
    const status: ConversationStatus = left ? 'left' : base;
    const missingExtension = reachable && OPEN_STATUSES.includes(status) && missingHere.includes(item.agent);
    const waitsForExtension = missingExtension && MOVE_NEEDS_EXTENSION.includes(item.agent);
    const message = waitsForExtension || left ? undefined : (item.run?.message ?? (status === 'kept' ? KEPT_MESSAGE : undefined));
    return { id: item.id, agent: item.agent, chats: item.chats, size: formatBytes(item.bytes), lastUsed: formatDate(item.lastModifiedMs), status, percent: item.run?.percent, message, missingExtension, waitsForExtension };
}

/** Agents whose conversations wait for their official extension, given the official extensions enabled on the remote host. */
export function agentsWaitingForExtension(installed: readonly RemoteExtensionInfo[]): AgentKind[] {
    return missingAgents(installed, MOVE_NEEDS_EXTENSION);
}

/**
 * Builds one screen item from the groups that came from the same remote folder (shadow name). Buttons appear only when groups remain and none is in progress.
 * If windowBusy, a move is running in this window, so the button that changes the window's folder (openAndMove) is not shown.
 * missingHere is an agent whose official extension is missing on this window's remote host. Marked on groups that will move to this host.
 * missing means the folder to move to on this window's host was not found. Then the card explains it and also offers to keep the chats on this computer.
 * kept means the user chose that. The card is no longer a pending task, but its button still moves the chats.
 */
function conversationView(shadowKey: string, items: ConversationInput[], folders: RemoteFolder[], blocked: boolean, windowBusy: boolean, missingHere: readonly AgentKind[], missing: boolean, kept: boolean): ConversationView {
    const target: ConversationOrigin = { shadowKey, origin: items.find((item) => item.origin)?.origin };
    const here = folderHere(target, folders);
    const onThisHost = here ? undefined : folderOnThisHost(target.origin, folders);
    const other = here || onThisHost ? undefined : sameFolderOtherHost(target, folders);
    const reachable = !blocked && (here !== undefined || onThisHost !== undefined || other !== undefined);
    const sources = [...items].sort((a, b) => AGENT_ORDER.indexOf(a.agent) - AGENT_ORDER.indexOf(b.agent)).map((item) => sourceView(item, reachable, missingHere, kept));
    const known = target.origin ?? here;
    const actions: ConversationAction[] = [];
    const open = sources.some((source) => OPEN_STATUSES.includes(source.status));
    const left = sources.some((source) => source.status === 'left');
    const busy = sources.some((source) => BUSY_STATUSES.includes(source.status));
    // If every remaining group waits for its official extension on this host, a move from here would do nothing, so the button appears once it is installed.
    const movable = sources.some((source) => (OPEN_STATUSES.includes(source.status) || source.status === 'left') && !source.waitsForExtension);
    const moveTarget = here ?? onThisHost ?? other;
    const missingOn = reachable && missing && moveTarget && (open || left) ? hostLabel(moveTarget.authority) : undefined;
    if (!blocked && (open || left) && !busy) {
        if (here) {
            if (movable) {
                actions.push('moveHere');
            }
        } else if (onThisHost) {
            if (movable) {
                actions.push('moveOnThisHost');
            }
        } else {
            if (other && movable) {
                actions.push('moveToThisHost');
            }
            if (target.origin && !windowBusy) {
                actions.push('openAndMove');
            }
        }
        if (missingOn && open) {
            actions.push('keepLocal');
        }
    }
    return {
        id: shadowKey,
        host: known ? hostLabel(known.authority) : undefined,
        remotePath: known?.path,
        sources,
        message: known ? undefined : UNKNOWN_ORIGIN_MESSAGE,
        actions,
        thisHost: other ? hostLabel(other.authority) : undefined,
        missingOn,
        kept: left,
    };
}

/** Collects groups by remote folder (shadow name), keeping first-seen order. */
export function groupByFolder(items: ConversationInput[]): Map<string, ConversationInput[]> {
    const groups = new Map<string, ConversationInput[]>();
    for (const item of items) {
        groups.set(item.shadowKey, [...(groups.get(item.shadowKey) ?? []), item]);
    }
    return groups;
}

function conversationsStep(input: WizardInput, blocked: boolean, missingHere: readonly AgentKind[]): ConversationsStepView {
    const visible = input.conversations.filter((item) => !item.settled || item.run);
    const statuses = input.conversations.map(inputStatus);
    // If this window is about to open another folder, the window will change soon, so no buttons are shown.
    const leaving = statuses.includes('opening');
    const windowBusy = statuses.some((status) => BUSY_STATUSES.includes(status));
    const items = [...groupByFolder(visible)].map(([shadowKey, group]) => conversationView(shadowKey, group, input.remoteFolders, blocked || leaving, windowBusy, missingHere, input.missingFolders.includes(shadowKey), input.keptLocal.includes(shadowKey)));
    const shown = items.flatMap((item) => item.sources.map((source) => source.status));
    let state: StepState = 'done';
    if (blocked && items.length > 0) {
        state = 'waiting';
    } else if (shown.includes('failed')) {
        state = 'warning';
    } else if (shown.some((status) => status === 'pending' || status === 'opening' || status === 'moving')) {
        state = 'action';
    }
    return { state, blocked, items };
}

/** All per-agent groups on the screen. */
function allSources(view: WizardView): AgentConversationsView[] {
    return view.conversations.items.flatMap((item) => item.sources);
}

/** If the remote state is known, agents whose official extension is missing on this window's remote host. Empty list if unknown. */
function missingOnThisHost(status: OfficialStatus): AgentKind[] {
    return status.known ? status.items.filter((item) => item.version === undefined).map((item) => item.agent) : [];
}

/**
 * (4) Install Claude Code and Codex on the remote host. Always shown in a remote window.
 * While the remote state is unknown, it shows that it is checking, or why the check failed.
 * An extension missing on the remote host is a pending task (the setup page is shown automatically). An extension the user marked as unused is optional.
 * However, if a conversation to move from this window to this remote host is waiting for that extension, it is a pending task even if marked as unused.
 */
export function officialStep(status: OfficialStatus, blocked: boolean, conversations: ConversationsStepView): OfficialStepView {
    if (!status.known) {
        return { state: status.error === undefined ? 'waiting' : 'warning', host: status.host, blocked, checking: status.error === undefined, message: status.error, items: [] };
    }
    const waiting = new Set(conversations.items.flatMap((item) => item.sources.filter((source) => source.missingExtension).map((source) => source.agent)));
    const items: OfficialRowView[] = status.items.map((item) => {
        const missing = item.version === undefined;
        const chatsWaiting = missing && waiting.has(item.agent);
        const open = missing && !blocked && !item.installing;
        return {
            agent: item.agent,
            name: item.name,
            version: item.version,
            installing: item.installing,
            error: item.error,
            notUsed: item.notUsed,
            chatsWaiting,
            needed: missing && !blocked && (!item.notUsed || chatsWaiting),
            canInstall: open,
            canDecline: open && !item.notUsed && !chatsWaiting,
        };
    });
    const missing = items.filter((item) => item.version === undefined);
    let state: StepState = 'done';
    if (missing.length === 0) {
        // Both are installed.
    } else if (blocked) {
        state = 'waiting';
    } else if (missing.some((item) => item.error !== undefined)) {
        state = 'warning';
    } else if (missing.some((item) => item.installing || item.needed)) {
        state = 'action';
    } else {
        state = 'optional';
    }
    return { state, host: status.host, blocked, checking: false, message: undefined, items };
}

function remoteLegacyStep(input: WizardInput): RemoteLegacyStepView | undefined {
    const remote = input.legacy.remote;
    if (!remote) {
        return undefined;
    }
    const data = remote.data?.exists ? remote.data : undefined;
    const leftovers = remote.extensions.length > 0 || data !== undefined;
    if (!leftovers && !remote.cleaned && !remote.error) {
        return undefined;
    }
    const inUse = (remote.data?.inUse ?? 0) > 0;
    let state: StepState = 'done';
    if (remote.error || (leftovers && inUse && !remote.cleaning)) {
        state = 'warning';
    } else if (leftovers || remote.cleaning) {
        state = 'action';
    }
    return {
        state,
        host: remote.host,
        extensions: remote.extensions.map((extension) => `${extension.id} ${extension.version}`),
        dataPath: data?.path,
        dataSize: data ? formatBytes(data.bytes) : undefined,
        orphaned: remote.data?.orphaned ?? 0,
        inUse,
        busy: remote.cleaning,
        message: remote.error,
    };
}

/**
 * (7) Internet relay. undefined if this is not a Remote-SSH window.
 * If the relay is off and the remote host cannot reach the internet directly (blocked), it is a required task unless the user chose not to use it.
 * If the internet is reachable, another proxy is used, or the state is not known yet, it is optional.
 */
export function relayStep(status: RelayStatus): RelayStepView | undefined {
    if (status.state === 'unsupported' || !status.host) {
        return undefined;
    }
    const required = status.state === 'off' && status.internet === 'blocked' && !status.declined;
    const pending = required || status.state === 'restart' || status.state === 'conflict';
    const state = required ? 'action' : RELAY_STEP_STATES[status.state];
    const actions = status.busy ? [] : required ? RELAY_REQUIRED_ACTIONS : RELAY_ACTIONS[status.state];
    const blocked = status.state === 'on' ? status.blocked.map((item) => ({ domain: item.domain, relayable: item.relayable })) : [];
    return { state, relay: status.state, host: status.host, port: status.port, standby: status.proxy === 'standby', internet: status.internet, message: status.message, busy: status.busy, pending, actions, builtInDomains: [...BUILT_IN_RELAY_DOMAINS], addedDomains: status.addedDomains, blocked };
}

/** Builds the setup page view state. */

export function buildWizardView(input: WizardInput): WizardView {
    const legacy = legacyStep(input);
    const settings = settingsStep(input);
    const reload = reloadStep(input);
    const blocked = input.legacy.installed.length > 0 || reload.state === 'action';
    const conversations = conversationsStep(input, blocked, missingOnThisHost(input.official));
    const official = officialStep(input.official, blocked, conversations);
    const remoteLegacy = remoteLegacyStep(input);
    const relay = relayStep(input.relay);
    const officialSettled = official.state === 'done' || official.state === 'optional';
    const complete = legacy.state === 'done' && settings.state === 'done' && reload.state === 'done' && officialSettled && conversations.state === 'done' && (remoteLegacy === undefined || remoteLegacy.state === 'done') && relay?.pending !== true;
    return { legacy, settings, reload, official, conversations, remoteLegacy, relay, complete };
}

/** Number of remaining conversations (groups not moved or failed). */
export function pendingChats(view: WizardView): number {
    return allSources(view).filter((source) => OPEN_STATUSES.includes(source.status)).reduce((sum, source) => sum + source.chats, 0);
}

/** Number of remaining conversations that can be moved now, without those waiting for an official extension. */
function movableChats(view: WizardView): number {
    return allSources(view).filter((source) => OPEN_STATUSES.includes(source.status) && !source.waitsForExtension).reduce((sum, source) => sum + source.chats, 0);
}

/** Whether there is something to tell the user. Used when showing the setup page automatically. */
export function needsAttention(view: WizardView): boolean {
    return view.legacy.state === 'action' || allSources(view).some((source) => OPEN_STATUSES.includes(source.status)) || officialNeeded(view).length > 0 || view.remoteLegacy?.state === 'action' || view.relay?.pending === true;
}

/** Names of the official extensions that need to be installed on the remote host. */
function officialNeeded(view: WizardView): string[] {
    return view.official.items.filter((item) => item.needed).map((item) => item.name);
}

/**
 * Whether there is something that can be done right from this window: conversations that can move to this remote host without changing the window's folder, official extensions missing on this remote host,
 * and old Airlock cleanup on this remote host.
 * Used to show the page once more in this window even if another window already showed it in this VS Code session.
 */
export function hasWorkOnlyHere(view: WizardView): boolean {
    const movableHere = view.conversations.items.some((item) => !item.kept && item.actions.some((action) => action !== 'openAndMove' && action !== 'keepLocal'));
    return movableHere || officialNeeded(view).length > 0 || view.remoteLegacy?.state === 'action' || view.relay?.pending === true;
}

/** Status bar item. undefined if there is nothing to report. */
export function statusSummary(view: WizardView): StatusSummary | undefined {
    if (view.legacy.state === 'action') {
        return { text: '$(warning) Remove old Airlock', tooltip: 'AI Agent for Airgap Env is paused until the old Airlock extension is removed. Click to open the setup.', warning: true };
    }
    if (view.reload.state === 'action') {
        return { text: '$(sync) Reload to finish setup', tooltip: 'Reload the window to finish the AI Agent for Airgap Env setup. Click to open the setup.', warning: false };
    }
    if (allSources(view).some((source) => source.status === 'moving')) {
        return { text: '$(sync~spin) Moving chats', tooltip: 'Moving conversations to the remote host. Click to open the setup.', warning: false };
    }
    const installing = view.official.items.filter((item) => item.installing).map((item) => item.name);
    if (installing.length > 0) {
        const where = view.official.host ?? 'the remote host';
        return { text: `$(sync~spin) Installing ${installing.join(', ')}`, tooltip: `Installing ${installing.join(' and ')} on ${where}. Click to open the setup.`, warning: false };
    }
    // Conversations that wait for an official extension are reported as the install below.
    const chats = movableChats(view);
    if (chats > 0) {
        return { text: `$(cloud-upload) ${chats} ${chats === 1 ? 'chat' : 'chats'} to move`, tooltip: 'Conversations from the old Airlock are still on this computer. Click to move them to the remote host.', warning: false };
    }
    if (view.remoteLegacy?.state === 'action') {
        return { text: `$(trash) Old Airlock on ${view.remoteLegacy.host}`, tooltip: 'The old Airlock left files on this remote host. Click to clean them up.', warning: false };
    }
    if (view.legacy.state === 'warning') {
        return { text: '$(warning) Old Airlock elsewhere', tooltip: 'The old Airlock is still running in another VS Code window or profile. Click to open the setup.', warning: true };
    }
    const needed = officialNeeded(view);
    if (needed.length > 0 && view.relay?.pending !== true) {
        const names = needed.join(' and ');
        return { text: `$(extensions) Install ${names}`, tooltip: `${names} ${needed.length === 1 ? 'is' : 'are'} not installed on ${view.official.host ?? 'the remote host'}. Click to open the setup.`, warning: true };
    }
    return relaySummary(view.relay);
}

/** Relay item in the status bar. Shown when there is no other pending task. undefined if the relay is off. */
function relaySummary(relay: RelayStepView | undefined): StatusSummary | undefined {
    switch (relay?.relay) {
        case 'off':
            return relay.pending ? { text: '$(radio-tower) Turn on relay', tooltip: `${relay.host} cannot reach the internet. Click to turn on the internet relay so that Claude Code and Codex there can reach their services through this computer.`, warning: true } : undefined;
        case 'restart':
            return { text: '$(radio-tower) Restart for relay', tooltip: `Restart the VS Code Server on ${relay.host} to start the internet relay. Click to open the setup.`, warning: true };
        case 'conflict':
            return { text: '$(radio-tower) Relay port in use', tooltip: `Another program uses the relay port on ${relay.host}. Click to choose another port.`, warning: true };
        case 'error':
            return { text: '$(radio-tower) Relay error', tooltip: `The internet relay for ${relay.host} could not start. Click to see why.`, warning: true };
        case 'connecting':
            return { text: '$(sync~spin) Relay', tooltip: `Connecting the internet relay for ${relay.host}.`, warning: false };
        case 'on':
            return { text: '$(radio-tower) Relay', tooltip: `Internet relay is on for ${relay.host}: domains on the relay list go through this computer. Click to open the setup.`, warning: false };
        default:
            return undefined;
    }
}

/** Validates a webview request. undefined if the format is wrong. */
export function parseWizardRequest(raw: unknown): WizardRequest | undefined {
    const message = raw as { type?: unknown; id?: unknown; action?: unknown; domain?: unknown; agent?: unknown } | null;
    switch (message?.type) {
        case 'ready':
        case 'removeLegacy':
        case 'reload':
        case 'cleanRemote':
        case 'showLog':
        case 'close':
            return { type: message.type };
        case 'installOfficial':
        case 'declineOfficial':
            return AGENT_NAMES.includes(message.agent as AgentKind) ? { type: message.type, agent: message.agent as AgentKind } : undefined;
        case 'move':
            return typeof message.id === 'string' && ACTIONS.includes(message.action as ConversationAction) ? { type: 'move', id: message.id, action: message.action as ConversationAction } : undefined;
        case 'relay':
            return RELAY_ACTION_NAMES.includes(message.action as RelayAction) ? { type: 'relay', action: message.action as RelayAction } : undefined;
        case 'relayDomain':
            return typeof message.domain === 'string' && message.domain !== '' && message.domain.length <= MAX_DOMAIN_TEXT ? { type: 'relayDomain', domain: message.domain } : undefined;
        default:
            return undefined;
    }
}

/** If none of the other windows' alive markers is recent, this is treated as a new VS Code session. */
export function isNewRun(otherWindowTimes: number[], now: number, aliveMs: number): boolean {
    return !otherWindowTimes.some((time) => now - time < aliveMs);
}

/**
 * Whether the 'already shown in this session' marker can be removed. If the window that created it is no longer alive, it is a marker from a previous session.
 * A window writes its alive marker before the shown marker, so a marker just created by a window restored together with this one is not removed.
 */
export function shouldResetShownMarker(claimer: string | undefined, aliveWindowIds: string[]): boolean {
    return claimer !== undefined && !aliveWindowIds.includes(claimer);
}

/** Validates a move request left by another window. undefined if the format is wrong. */
export function parsePendingMove(text: string): PendingMove | undefined {
    try {
        const value = JSON.parse(text) as Partial<PendingMove> | null;
        const folder = value?.folder;
        if (typeof value?.id === 'string' && typeof folder?.authority === 'string' && typeof folder.path === 'string' && Number.isFinite(value.requestedAt)) {
            return { id: value.id, folder: { authority: folder.authority, path: folder.path }, requestedAt: value.requestedAt as number };
        }
    } catch {
        // If the format is wrong, treat it as no request.
    }
    return undefined;
}

/** Returns the folder if the move request is for this window's remote folder and is not stale. */
export function matchPendingMove<T extends RemoteFolder>(pending: PendingMove | undefined, folders: T[], now: number, maxAgeMs: number): T | undefined {
    if (!pending || now - pending.requestedAt > maxAgeMs) {
        return undefined;
    }
    return folders.find((folder) => sameRemoteFolder(folder, pending.folder));
}

/** Confirmation text saying the remote CLI may delete moved conversations. settingsFile is the settings file where the user can change the retention period (absent under an administrator policy). */
export interface RetentionWarning {
    message: string;
    detail: string;
    settingsFile?: string;
}

/**
 * Text shown when some conversations to move have not been used for longer than the remote CLI's retention period (cleanupPeriodDays).
 * This extension does not change Claude settings, so it only tells what gets deleted and where to change it.
 */
export function retentionWarning(check: RetentionCheck, host: string): RetentionWarning {
    const { days, source, file, userSettingsFile } = check.retention;
    const one = check.expired === 1;
    const them = one ? 'it' : 'them';
    const settingsFile = source === 'managed' ? undefined : source === 'default' ? userSettingsFile : file;
    const origin = source === 'managed'
        ? 'Your administrator set this period with cleanupPeriodDays, so only your administrator can change it.'
        : source === 'default'
            ? 'This is the default because cleanupPeriodDays is not set.'
            : `This period comes from cleanupPeriodDays in ${file}.`;
    const advice = settingsFile ? ` To keep ${them}, set cleanupPeriodDays in ${settingsFile} to a larger number of days (for example ${SUGGESTED_RETENTION_DAYS}) before moving the chats.` : '';
    return {
        message: `Claude Code on ${host} deletes chats that have not been used for ${days} days.`,
        detail: `${check.expired} of the ${check.total} chats you are moving ${one ? 'was' : 'were'} last used more than ${days} days ago, so Claude Code will delete ${them} the next time it starts on ${host}. ${origin}${advice}`,
        settingsFile,
    };
}
