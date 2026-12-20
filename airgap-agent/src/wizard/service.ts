/**
 * 처음 실행 마법사 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 화면 상태 계산, 웹뷰 요청 검증, 상태 표시줄 문구, 자동으로 띄울지 판단을 맡는다.
 * 자동으로 띄우는 것은 VS Code 실행마다 한 번이다. "실행"은 이 확장이 켜진 창이 하나도 없다가 처음 켜진 때부터로 본다.
 * 다만 그 창에서만 할 수 있는 일(그 원격 폴더로 옮길 대화, 그 원격 호스트의 옛 Airlock 정리)이 있으면 그 창에서 한 번 더 띄운다.
 */

import { hostLabel, sameRemoteFolder } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import { legacyShadowDirName } from '../legacy/service';

import type { ConversationAction, ConversationInput, ConversationStatus, ConversationView, ConversationsStepView, LegacyStepView, PendingMove, ReloadStepView, RemoteLegacyStepView, SettingsStepView, StatusSummary, StepState, WizardInput, WizardRequest, WizardView } from './model';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];
const BYTE_STEP = 1024;
const DATE_LENGTH = 'YYYY-MM-DD'.length;
const ACTIONS: readonly ConversationAction[] = ['moveHere', 'moveToThisHost', 'openAndMove'];
/** 할 일로 보는 대화 기록 상태. */
const OPEN_STATUSES: readonly ConversationStatus[] = ['pending', 'failed'];
const KEPT_MESSAGE = 'Some files stayed on this computer because the remote host already has different files with the same names.';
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

/** 대화 기록 묶음이 이 창의 원격 폴더와 같은 곳에서 왔으면 그 폴더. 원래 위치를 모르면 shadow 이름(해시)으로 찾는다. */
export function folderHere<T extends RemoteFolder>(item: ConversationInput, folders: T[]): T | undefined {
    const origin = item.origin;
    if (origin) {
        return folders.find((folder) => sameRemoteFolder(folder, origin));
    }
    return folders.find((folder) => legacyShadowDirName(folder.authority, folder.path) === item.shadowKey);
}

/** 같은 경로를 다른 연결 이름으로 연 이 창의 폴더. 같은 서버를 여러 별칭으로 쓰는 경우다. */
export function sameFolderOtherHost<T extends RemoteFolder>(item: ConversationInput, folders: T[]): T | undefined {
    const origin = item.origin;
    return origin ? folders.find((folder) => folder.path === origin.path && !sameRemoteFolder(folder, origin)) : undefined;
}

function conversationView(item: ConversationInput, folders: RemoteFolder[], blocked: boolean): ConversationView {
    const status: ConversationStatus = item.run?.status ?? (item.settled ? 'kept' : 'pending');
    const here = folderHere(item, folders);
    const other = here ? undefined : sameFolderOtherHost(item, folders);
    const known = item.origin ?? here;
    const actions: ConversationAction[] = [];
    if (!blocked && OPEN_STATUSES.includes(status)) {
        if (here) {
            actions.push('moveHere');
        } else {
            if (other) {
                actions.push('moveToThisHost');
            }
            if (item.origin) {
                actions.push('openAndMove');
            }
        }
    }
    let message = item.run?.message;
    if (!message && status === 'kept') {
        message = KEPT_MESSAGE;
    } else if (!message && !known) {
        message = UNKNOWN_ORIGIN_MESSAGE;
    }
    return {
        id: item.id,
        host: known ? hostLabel(known.authority) : undefined,
        remotePath: known?.path,
        chats: item.chats,
        size: formatBytes(item.bytes),
        lastUsed: formatDate(item.lastModifiedMs),
        status,
        percent: item.run?.percent,
        message,
        actions,
        thisHost: other ? hostLabel(other.authority) : undefined,
    };
}

function conversationsStep(input: WizardInput, blocked: boolean): ConversationsStepView {
    const items = input.conversations.filter((item) => !item.settled || item.run).map((item) => conversationView(item, input.remoteFolders, blocked));
    let state: StepState = 'done';
    if (blocked && items.length > 0) {
        state = 'waiting';
    } else if (items.some((item) => item.status === 'failed')) {
        state = 'warning';
    } else if (items.some((item) => item.status === 'pending' || item.status === 'opening' || item.status === 'moving')) {
        state = 'action';
    }
    return { state, blocked, items };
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

/** 마법사 화면 상태를 만든다. */
export function buildWizardView(input: WizardInput): WizardView {
    const legacy = legacyStep(input);
    const settings = settingsStep(input);
    const reload = reloadStep(input);
    const conversations = conversationsStep(input, input.legacy.installed.length > 0 || reload.state === 'action');
    const remoteLegacy = remoteLegacyStep(input);
    const complete = legacy.state === 'done' && settings.state === 'done' && reload.state === 'done' && conversations.state === 'done' && (remoteLegacy === undefined || remoteLegacy.state === 'done');
    return { legacy, settings, reload, conversations, remoteLegacy, complete };
}

/** 남은 대화 수(옮기지 않았거나 실패한 묶음). */
export function pendingChats(view: WizardView): number {
    return view.conversations.items.filter((item) => OPEN_STATUSES.includes(item.status)).reduce((sum, item) => sum + item.chats, 0);
}

/** 사용자에게 알려야 할 일이 있는지. 마법사를 자동으로 띄울 때 쓴다. */
export function needsAttention(view: WizardView): boolean {
    return view.legacy.state === 'action' || view.conversations.items.some((item) => OPEN_STATUSES.includes(item.status)) || view.remoteLegacy?.state === 'action';
}

/**
 * 이 창에서만 할 수 있는 일이 있는지. 이 창의 원격 폴더로 옮길 대화나 이 원격 호스트의 옛 Airlock 정리가 그렇다.
 * 이번 VS Code 실행에서 다른 창이 마법사를 이미 띄웠어도 이 창에서 한 번 더 띄우는 데 쓴다.
 */
export function hasWorkOnlyHere(view: WizardView): boolean {
    const movableHere = view.conversations.items.some((item) => item.actions.some((action) => action === 'moveHere' || action === 'moveToThisHost'));
    return movableHere || view.remoteLegacy?.state === 'action';
}

/** 상태 표시줄 항목. 알릴 것이 없으면 undefined. */
export function statusSummary(view: WizardView): StatusSummary | undefined {
    if (view.legacy.state === 'action') {
        return { text: '$(warning) Remove old Airlock', tooltip: 'AI Agent for Airgap Env is paused until the old Airlock extension is removed. Click to open the setup.', warning: true };
    }
    if (view.reload.state === 'action') {
        return { text: '$(sync) Reload to finish setup', tooltip: 'Reload the window to finish the AI Agent for Airgap Env setup. Click to open the setup.', warning: false };
    }
    if (view.conversations.items.some((item) => item.status === 'moving')) {
        return { text: '$(sync~spin) Moving chats', tooltip: 'Moving conversations to the remote host. Click to open the setup.', warning: false };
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
    return undefined;
}

/** 웹뷰 요청을 검증한다. 형식이 다르면 undefined. */
export function parseWizardRequest(raw: unknown): WizardRequest | undefined {
    const message = raw as { type?: unknown; id?: unknown; action?: unknown } | null;
    switch (message?.type) {
        case 'ready':
        case 'removeLegacy':
        case 'reload':
        case 'cleanRemote':
        case 'showLog':
        case 'close':
            return { type: message.type };
        case 'move':
            return typeof message.id === 'string' && ACTIONS.includes(message.action as ConversationAction) ? { type: 'move', id: message.id, action: message.action as ConversationAction } : undefined;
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
