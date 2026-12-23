/**
 * 처음 실행 마법사 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 화면 상태 계산, 웹뷰 요청 검증, 상태 표시줄 문구, 자동으로 띄울지 판단을 맡는다.
 * 자동으로 띄우는 것은 VS Code 실행마다 한 번이다. "실행"은 이 확장이 켜진 창이 하나도 없다가 처음 켜진 때부터로 본다.
 * 다만 그 창에서만 할 수 있는 일(그 원격 폴더로 옮길 대화, 그 원격 호스트의 옛 Airlock 정리)이 있으면 그 창에서 한 번 더 띄운다.
 */

import type { RetentionCheck } from '../claude-code/migration/model';
import { hostLabel, sameRemoteFolder, sameRemoteHost } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import { legacyShadowDirName } from '../legacy/service';
import type { OfficialStatus } from '../official/model';
import type { RelayState, RelayStatus } from '../relay/model';
import { BUILT_IN_RELAY_DOMAINS } from '../relay/service';

import type { AgentConversationsView, AgentKind, ConversationAction, ConversationInput, ConversationStatus, ConversationView, ConversationsStepView, LegacyStepView, OfficialRowView, OfficialStepView, PendingMove, RelayAction, RelayStepView, ReloadStepView, RemoteLegacyStepView, SettingsStepView, StatusSummary, StepState, WizardInput, WizardRequest, WizardView } from './model';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const BYTE_STEP = 1024;
const DATE_LENGTH = 'YYYY-MM-DD'.length;
const ACTIONS: readonly ConversationAction[] = ['moveHere', 'moveOnThisHost', 'moveToThisHost', 'openAndMove'];
/** 할 일로 보는 대화 기록 상태. */
const OPEN_STATUSES: readonly ConversationStatus[] = ['pending', 'failed'];
/** 진행 중인 대화 기록 상태. 그동안 그 폴더의 버튼은 감춘다. */
const BUSY_STATUSES: readonly ConversationStatus[] = ['opening', 'moving'];
/** 한 폴더 안에서 보여 주는 에이전트 순서. */
const AGENT_ORDER: readonly AgentKind[] = ['claude', 'codex'];
/** 웹뷰 요청에서 받는 에이전트 이름. */
const AGENT_NAMES: readonly AgentKind[] = ['claude', 'codex'];
const KEPT_MESSAGE = 'Some files stayed on this computer because the remote host already has different files with the same names.';
/** 보관 기간을 늘리라고 안내할 때 드는 예. CLI 가 오래 보관하려면 넣으라고 안내하는 값과 같다(약 10년). */
const SUGGESTED_RETENTION_DAYS = 3650;
/** 중계 상태별로 보여 줄 버튼. 첫 번째가 주 동작이다. */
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
/** 폐쇄망 호스트에서 중계를 권할 때의 버튼. */
const RELAY_REQUIRED_ACTIONS: RelayAction[] = ['turnOn', 'decline'];
/** 웹뷰가 보내는 도메인 글의 최대 길이(DNS 이름 253자에 대괄호와 `:포트`). */
const MAX_DOMAIN_TEXT = 262;
const UNKNOWN_ORIGIN_MESSAGE = 'The remote folder these chats came from is unknown. Open that folder in a window and they are recognized there.';

/** 사람이 읽는 크기. */
export function formatBytes(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= BYTE_STEP && unit < BYTE_UNITS.length - 1) {
        value /= BYTE_STEP;
        unit += 1;
    }
    return unit === 0 ? `${value} ${BYTE_UNITS[unit]}` : `${value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

/** 날짜(YYYY-MM-DD, UTC). 시각이 없으면 빈 문자열. */
export function formatDate(ms: number): string {
    return ms > 0 ? new Date(ms).toISOString().slice(0, DATE_LENGTH) : '';
}

/** `호스트:경로` 형태의 원격 폴더 이름. */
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
        // 옛 확장이 실행 중인 창에서는 지워도 되돌리므로, 창을 다시 연 뒤에 정리한다.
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

/** 대화 기록을 옮길 원격 폴더. 원래 위치를 모르면 origin 이 없다. */
type ConversationOrigin = Pick<ConversationInput, 'shadowKey' | 'origin'>;

/** 대화 기록이 이 창의 원격 폴더와 같은 곳에서 왔으면 그 폴더. 원래 위치를 모르면 shadow 이름(해시)으로 찾는다. */
export function folderHere<T extends RemoteFolder>(item: ConversationOrigin, folders: T[]): T | undefined {
    const origin = item.origin;
    if (origin) {
        return folders.find((folder) => sameRemoteFolder(folder, origin));
    }
    return folders.find((folder) => legacyShadowDirName(folder.authority, folder.path) === item.shadowKey);
}

/** 원래 원격 폴더와 같은 연결 이름으로 연 이 창의 폴더. 있으면 원래 폴더를 열지 않고 이 창에서 옮길 수 있다. */
export function folderOnThisHost<T extends RemoteFolder>(origin: RemoteFolder | undefined, folders: T[]): T | undefined {
    return origin ? folders.find((folder) => sameRemoteHost(folder, origin)) : undefined;
}

/** 같은 경로를 다른 연결 이름으로 연 이 창의 폴더. 같은 서버를 여러 별칭으로 쓰는 경우다. */
export function sameFolderOtherHost<T extends RemoteFolder>(item: ConversationOrigin, folders: T[]): T | undefined {
    const origin = item.origin;
    return origin ? folders.find((folder) => folder.path === origin.path && !sameRemoteFolder(folder, origin)) : undefined;
}

function inputStatus(item: ConversationInput): ConversationStatus {
    return item.run?.status ?? (item.settled ? 'kept' : 'pending');
}

/** 아직 옮기지 않았거나 실패한 묶음인지. 폴더의 버튼이 옮기는 대상이다. */
export function isOpenInput(item: ConversationInput): boolean {
    return OPEN_STATUSES.includes(inputStatus(item));
}

/** reachable 은 이 묶음을 이 창의 원격 호스트로 옮길 수 있다는 뜻이고, missingHere 는 그 호스트에 공식 확장이 없는 에이전트다. */
function sourceView(item: ConversationInput, reachable: boolean, missingHere: readonly AgentKind[]): AgentConversationsView {
    const status = inputStatus(item);
    const message = item.run?.message ?? (status === 'kept' ? KEPT_MESSAGE : undefined);
    const missingExtension = reachable && OPEN_STATUSES.includes(status) && missingHere.includes(item.agent);
    return { id: item.id, agent: item.agent, chats: item.chats, size: formatBytes(item.bytes), lastUsed: formatDate(item.lastModifiedMs), status, percent: item.run?.percent, message, missingExtension };
}

/**
 * 같은 원격 폴더(shadow 이름)에서 온 묶음들을 한 화면 항목으로 만든다. 남은 묶음이 있고 진행 중인 것이 없을 때만 버튼을 둔다.
 * windowBusy 면 이 창에서 옮기는 중이므로 창의 폴더를 바꾸는 버튼(openAndMove)은 두지 않는다.
 * missingHere 는 이 창의 원격 호스트에 공식 확장이 없는 에이전트다. 이 호스트로 옮길 묶음에 표시한다.
 */
function conversationView(shadowKey: string, items: ConversationInput[], folders: RemoteFolder[], blocked: boolean, windowBusy: boolean, missingHere: readonly AgentKind[]): ConversationView {
    const target: ConversationOrigin = { shadowKey, origin: items.find((item) => item.origin)?.origin };
    const here = folderHere(target, folders);
    const onThisHost = here ? undefined : folderOnThisHost(target.origin, folders);
    const other = here || onThisHost ? undefined : sameFolderOtherHost(target, folders);
    const reachable = !blocked && (here !== undefined || onThisHost !== undefined || other !== undefined);
    const sources = [...items].sort((a, b) => AGENT_ORDER.indexOf(a.agent) - AGENT_ORDER.indexOf(b.agent)).map((item) => sourceView(item, reachable, missingHere));
    const known = target.origin ?? here;
    const actions: ConversationAction[] = [];
    const open = sources.some((source) => OPEN_STATUSES.includes(source.status));
    const busy = sources.some((source) => BUSY_STATUSES.includes(source.status));
    if (!blocked && open && !busy) {
        if (here) {
            actions.push('moveHere');
        } else if (onThisHost) {
            actions.push('moveOnThisHost');
        } else {
            if (other) {
                actions.push('moveToThisHost');
            }
            if (target.origin && !windowBusy) {
                actions.push('openAndMove');
            }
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
    };
}

/** 묶음을 원격 폴더(shadow 이름)별로 모은다. 처음 나온 순서를 지킨다. */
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
    // 이 창이 다른 폴더를 열러 가는 중이면 창이 곧 바뀌므로 어떤 버튼도 두지 않는다.
    const leaving = statuses.includes('opening');
    const windowBusy = statuses.some((status) => BUSY_STATUSES.includes(status));
    const items = [...groupByFolder(visible)].map(([shadowKey, group]) => conversationView(shadowKey, group, input.remoteFolders, blocked || leaving, windowBusy, missingHere));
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

/** 화면의 모든 에이전트별 묶음. */
function allSources(view: WizardView): AgentConversationsView[] {
    return view.conversations.items.flatMap((item) => item.sources);
}

/** 원격 상태를 알면 이 창의 원격 호스트에 공식 확장이 없는 에이전트. 모르면 빈 목록이다. */
function missingOnThisHost(status: OfficialStatus): AgentKind[] {
    return status.known ? status.items.filter((item) => item.version === undefined).map((item) => item.agent) : [];
}

/**
 * ④ 원격에 Claude Code·Codex 설치. 원격 상태를 모르면 undefined.
 * 원격에 없는 확장은 할 일이다(마법사를 자동으로 띄운다). 사용자가 쓰지 않는다고 한 확장은 선택으로 둔다.
 * 다만 이 창에서 이 원격 호스트로 옮길 대화가 그 확장을 기다리면 쓰지 않는다고 했어도 할 일이다.
 */
export function officialStep(status: OfficialStatus, blocked: boolean, conversations: ConversationsStepView): OfficialStepView | undefined {
    if (!status.known) {
        return undefined;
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
        // 둘 다 설치되어 있다.
    } else if (blocked) {
        state = 'waiting';
    } else if (missing.some((item) => item.error !== undefined)) {
        state = 'warning';
    } else if (missing.some((item) => item.installing || item.needed)) {
        state = 'action';
    } else {
        state = 'optional';
    }
    return { state, host: status.host, blocked, items };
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
 * ⑦ 인터넷 중계. Remote-SSH 창이 아니면 undefined.
 * 꺼져 있고 원격이 인터넷에 직접 닿지 않으면(blocked) 사용자가 쓰지 않기로 하지 않은 한 꼭 할 일로 본다.
 * 인터넷이 되거나, 다른 프록시를 쓰거나, 아직 모르면 선택으로 둔다.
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

/** 마법사 화면 상태를 만든다. */

export function buildWizardView(input: WizardInput): WizardView {
    const legacy = legacyStep(input);
    const settings = settingsStep(input);
    const reload = reloadStep(input);
    const blocked = input.legacy.installed.length > 0 || reload.state === 'action';
    const conversations = conversationsStep(input, blocked, missingOnThisHost(input.official));
    const official = officialStep(input.official, blocked, conversations);
    const remoteLegacy = remoteLegacyStep(input);
    const relay = relayStep(input.relay);
    const officialSettled = official === undefined || official.state === 'done' || official.state === 'optional';
    const complete = legacy.state === 'done' && settings.state === 'done' && reload.state === 'done' && officialSettled && conversations.state === 'done' && (remoteLegacy === undefined || remoteLegacy.state === 'done') && relay?.pending !== true;
    return { legacy, settings, reload, official, conversations, remoteLegacy, relay, complete };
}

/** 남은 대화 수(옮기지 않았거나 실패한 묶음). */
export function pendingChats(view: WizardView): number {
    return allSources(view).filter((source) => OPEN_STATUSES.includes(source.status)).reduce((sum, source) => sum + source.chats, 0);
}

/** 사용자에게 알려야 할 일이 있는지. 마법사를 자동으로 띄울 때 쓴다. */
export function needsAttention(view: WizardView): boolean {
    return view.legacy.state === 'action' || allSources(view).some((source) => OPEN_STATUSES.includes(source.status)) || officialNeeded(view).length > 0 || view.remoteLegacy?.state === 'action' || view.relay?.pending === true;
}

/** 원격에 설치해야 하는 공식 확장 이름. */
function officialNeeded(view: WizardView): string[] {
    return view.official?.items.filter((item) => item.needed).map((item) => item.name) ?? [];
}

/**
 * 이 창에서 바로 할 수 있는 일이 있는지. 창의 폴더를 바꾸지 않고 이 원격 호스트로 옮길 대화, 이 원격 호스트에 없는 공식 확장,
 * 이 원격 호스트의 옛 Airlock 정리가 그렇다.
 * 이번 VS Code 실행에서 다른 창이 마법사를 이미 띄웠어도 이 창에서 한 번 더 띄우는 데 쓴다.
 */
export function hasWorkOnlyHere(view: WizardView): boolean {
    const movableHere = view.conversations.items.some((item) => item.actions.some((action) => action !== 'openAndMove'));
    return movableHere || officialNeeded(view).length > 0 || view.remoteLegacy?.state === 'action' || view.relay?.pending === true;
}

/** 상태 표시줄 항목. 알릴 것이 없으면 undefined. */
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
    const installing = view.official?.items.filter((item) => item.installing).map((item) => item.name) ?? [];
    if (installing.length > 0) {
        const where = view.official?.host ?? 'the remote host';
        return { text: `$(sync~spin) Installing ${installing.join(', ')}`, tooltip: `Installing ${installing.join(' and ')} on ${where}. Click to open the setup.`, warning: false };
    }
    const chats = pendingChats(view);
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
        return { text: `$(extensions) Install ${names}`, tooltip: `${names} ${needed.length === 1 ? 'is' : 'are'} not installed on ${view.official?.host ?? 'the remote host'}. Click to open the setup.`, warning: true };
    }
    return relaySummary(view.relay);
}

/** 상태 표시줄의 중계 항목. 다른 할 일이 없을 때 보인다. 꺼져 있으면 undefined. */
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

/** 웹뷰 요청을 검증한다. 형식이 다르면 undefined. */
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

/** 다른 창이 살아 있다는 표시 중 하나도 최근 것이 없으면 새 VS Code 실행으로 본다. */
export function isNewRun(otherWindowTimes: number[], now: number, aliveMs: number): boolean {
    return !otherWindowTimes.some((time) => now - time < aliveMs);
}

/**
 * "이번 실행에 이미 띄움" 표시를 지워도 되는지. 표시를 만든 창이 더 이상 살아 있지 않으면 지난 실행의 표시다.
 * 창은 살아 있다는 표시를 먼저 남긴 뒤 띄움 표시를 만드므로, 함께 복원된 창이 방금 만든 표시는 지우지 않는다.
 */
export function shouldResetShownMarker(claimer: string | undefined, aliveWindowIds: string[]): boolean {
    return claimer !== undefined && !aliveWindowIds.includes(claimer);
}

/** 다른 창이 남긴 이전 요청을 검증한다. 형식이 다르면 undefined. */
export function parsePendingMove(text: string): PendingMove | undefined {
    try {
        const value = JSON.parse(text) as Partial<PendingMove> | null;
        const folder = value?.folder;
        if (typeof value?.id === 'string' && typeof folder?.authority === 'string' && typeof folder.path === 'string' && Number.isFinite(value.requestedAt)) {
            return { id: value.id, folder: { authority: folder.authority, path: folder.path }, requestedAt: value.requestedAt as number };
        }
    } catch {
        // 형식이 다르면 요청이 없는 것으로 본다.
    }
    return undefined;
}

/** 이전 요청이 이 창의 원격 폴더를 위한 것이고 오래되지 않았으면 그 폴더를 반환한다. */
export function matchPendingMove<T extends RemoteFolder>(pending: PendingMove | undefined, folders: T[], now: number, maxAgeMs: number): T | undefined {
    if (!pending || now - pending.requestedAt > maxAgeMs) {
        return undefined;
    }
    return folders.find((folder) => sameRemoteFolder(folder, pending.folder));
}

/** 원격 CLI 가 옮긴 대화를 지울 수 있다는 확인 창 문구. settingsFile 은 사용자가 보관 기간을 바꿀 설정 파일이다(관리자 정책이면 없다). */
export interface RetentionWarning {
    message: string;
    detail: string;
    settingsFile?: string;
}

/**
 * 옮길 대화 가운데 원격 CLI 의 보관 기간(cleanupPeriodDays)보다 오래 쓰지 않은 것이 있을 때 보여 줄 문구.
 * 이 확장은 Claude 설정을 바꾸지 않으므로 무엇이 지워지는지와 어디서 바꾸는지만 알린다.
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
