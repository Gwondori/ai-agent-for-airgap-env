/**
 * Setup page data types. Does not depend on the vscode API.
 *
 * The page appears when the new extension runs and there is something left to do. The steps are: (1) remove old Airlock, (2) clean up settings (automatic),
 * (3) reopen the window, (4) install Claude Code and Codex on the remote host (after checking the remote state), (5) move conversation history (Claude Code and Codex) to the remote host,
 * (6) clean up old Airlock leftovers on the remote host (only in a remote window with leftovers), (7) internet relay (only in a Remote-SSH window).
 * Hidden steps are skipped, so later step numbers shift forward.
 * The webview only renders a WizardView and requests actions through WizardRequest.
 */

import type { RelayInternet } from 'airgap-agent-common/relay';

import type { RemoteFolder } from '../core/remote';
import type { LegacyStatus } from '../legacy/model';
import type { OfficialStatus } from '../official/model';
import type { RelayState, RelayStatus } from '../relay/model';

/** Step state. done: finished, action: the user has something to do, waiting: waiting for an earlier step, warning: could not finish, optional: not required. */
export type StepState = 'done' | 'action' | 'waiting' | 'warning' | 'optional';

/** (1) Remove old Airlock. */
export interface LegacyStepView {
    state: StepState;
    /** Installed old extensions (`<ID> <version>`). */
    extensions: string[];
    /** IDs of old extensions that could not be removed. */
    removeFailed: string[];
    /** An old extension in another window or profile changed the settings again. */
    otherWindows: boolean;
}

/** (2) Settings cleanup. */
export interface SettingsStepView {
    state: StepState;
    cleaned: string[];
    failed: string[];
    previousCliPaths: string[];
}

/** (3) Reopen the window. */
export interface ReloadStepView {
    state: StepState;
    /** If this window is an old Airlock workspace, the remote folder name to reopen (`host:path`). undefined if a plain reload is enough. */
    reopenFolder: string | undefined;
}

/** Agent that produced the conversation history. */
export type AgentKind = 'claude' | 'codex';

/** (4) One official extension on the remote host. */
export interface OfficialRowView {
    agent: AgentKind;
    name: string;
    /** Version enabled on the remote host. undefined if none. */
    version: string | undefined;
    installing: boolean;
    error: string | undefined;
    /** The user chose not to use it. */
    notUsed: boolean;
    /** A conversation to move to this remote host from this window is waiting for this extension. */
    chatsWaiting: boolean;
    /** Counts as a pending task. Not on the remote host, and either not marked as unused or a conversation to move is waiting. */
    needed: boolean;
    /** Show [Install]. */
    canInstall: boolean;
    /** Show [Don't Use]. */
    canDecline: boolean;
}

/**
 * (4) Install Claude Code and Codex on the remote host. Shown only in a remote window where the remote extension has reported the remote state.
 * An extension missing on the remote host is a pending task. An extension marked as unused is not a pending task unless a conversation to move is waiting for it.
 */
export interface OfficialStepView {
    state: StepState;
    /** Remote host name. undefined if unknown. */
    host: string | undefined;
    /** Cannot install because steps (1)-(3) are not finished. */
    blocked: boolean;
    /** The remote state has not been received yet. items is empty. */
    checking: boolean;
    /** Reason the remote state could not be checked. undefined if none. */
    message: string | undefined;
    items: OfficialRowView[];
}

/**
 * Actions available for the conversation history of one remote folder. Moves the folder's Claude Code and Codex conversations together.
 * - moveHere: this window is that remote folder. Move immediately.
 * - moveOnThisHost: the remote folder is on a host with the same connection name as this window. Move from this window without opening the folder.
 * - moveToThisHost: this window opened the same path under a different connection name. Ask for confirmation, then move to this window's host.
 * - openAndMove: open that remote folder in this window (the window's folder changes) and continue the move. For a different host.
 * - keepLocal: the folder is missing on this window's host and the user keeps the chats on this computer. They are no longer a pending task.
 */
export type ConversationAction = 'moveHere' | 'moveOnThisHost' | 'moveToThisHost' | 'openAndMove' | 'keepLocal';

/**
 * State of a conversation history group. kept: finished, but files that differ from the remote host were left on the local machine.
 * left: not moved because the user chose to keep the folder's chats on this computer. Not a pending task, but can still be moved.
 */
export type ConversationStatus = 'pending' | 'opening' | 'moving' | 'moved' | 'kept' | 'left' | 'failed';

/** (5) Conversation history group of one agent in one remote folder. */
export interface AgentConversationsView {
    /** Group ID. For Claude Code, the local history folder path; for Codex, a value built from the local Codex home and the shadow name. */
    id: string;
    agent: AgentKind;
    chats: number;
    /** Human-readable size (e.g. `48.2 MB`). */
    size: string;
    /** Last modified date (YYYY-MM-DD). */
    lastUsed: string;
    status: ConversationStatus;
    /** Progress (0-100) while moving. */
    percent: number | undefined;
    /** Result or error description. */
    message: string | undefined;
    /** Can be moved to this window's remote host, but that host lacks this agent's official extension. */
    missingExtension: boolean;
    /** missingExtension, and the move needs that extension (Codex lists the moved chats with its CLI). Not moved until it is installed. */
    waitsForExtension: boolean;
}

/** (5) Conversation history from one remote folder. The button moves the folder's remaining groups in turn, regardless of agent. */
export interface ConversationView {
    /** Remote folder ID (old shadow name). Used by requests to refer to the folder. */
    id: string;
    /** Original remote host name. undefined if unknown. */
    host: string | undefined;
    /** Original remote project path. undefined if unknown. */
    remotePath: string | undefined;
    /** Groups per agent. Claude Code comes first. */
    sources: AgentConversationsView[];
    /** Description of the whole folder (when the original location is unknown). */
    message: string | undefined;
    actions: ConversationAction[];
    /** Host name of this window to move to with moveToThisHost. */
    thisHost: string | undefined;
    /** Host name on which the folder to move to was not found (deleted, renamed or moved). undefined if it exists or was not checked. */
    missingOn: string | undefined;
    /** The user chose to keep these chats on this computer. */
    kept: boolean;
}

/** (5) Move conversation history. */
export interface ConversationsStepView {
    state: StepState;
    /** Cannot move because steps (1)-(3) are not finished. */
    blocked: boolean;
    items: ConversationView[];
}

/** (6) Clean up old Airlock on the remote host. Shown only in a remote window with leftovers, or when cleaned up in this window. */
export interface RemoteLegacyStepView {
    state: StepState;
    host: string;
    /** Remaining old remote extensions (`<ID> <version>`). */
    extensions: string[];
    /** Path of the remaining old Codex directory. undefined if none. */
    dataPath: string | undefined;
    /** Human-readable size of the old Codex directory. */
    dataSize: string | undefined;
    /** Number of ownerless old Codex servers left over that cleanup will stop. */
    orphaned: number;
    /** Another window or machine is using old Airlock. */
    inUse: boolean;
    /** Cleanup is in progress. */
    busy: boolean;
    /** Error description. */
    message: string | undefined;
}

/** (7) Actions available in the internet relay step. decline means not using the relay on this host. */
export type RelayAction = 'turnOn' | 'turnOff' | 'restart' | 'newPort' | 'editDomains' | 'decline';

/** (7) Internet relay. Shown only in a Remote-SSH window. */
export interface RelayStepView {
    state: StepState;
    relay: RelayState;
    /** Remote-SSH host name. */
    host: string;
    port: number | undefined;
    /** Another window on the same host receives the requests. */
    standby: boolean;
    /** How the remote host reaches the internet (result checked while the relay is off). */
    internet: RelayInternet;
    message: string | undefined;
    busy: boolean;
    /** Counts as a pending task (remote server restart needed, port conflict, or relay off while the remote host cannot reach the internet). */
    pending: boolean;
    actions: RelayAction[];
    /** Domains that are always relayed. */
    builtInDomains: string[];
    /** Domains added by the user. */
    addedDomains: string[];
    /** Domains outside the relay list that could not be reached while relaying. If relayable, [Relay] can add them to the user list. */
    blocked: { domain: string; relayable: boolean }[];
}

/** Whole screen drawn by the webview. */
export interface WizardView {
    legacy: LegacyStepView;
    settings: SettingsStepView;
    reload: ReloadStepView;
    /** Always shown, so that the user can see whether Claude Code and Codex are on the remote host. checking while the remote state is not known yet. */
    official: OfficialStepView;
    conversations: ConversationsStepView;
    /** undefined if this is not a remote window or nothing is left on the remote host. */
    remoteLegacy: RemoteLegacyStepView | undefined;
    /** undefined if this is not a Remote-SSH window. */
    relay: RelayStepView | undefined;
    /** Nothing is left to do. */
    complete: boolean;
}

/** Requests sent by the webview. */
export type WizardRequest =
    | { type: 'ready' }
    | { type: 'removeLegacy' }
    | { type: 'reload' }
    | { type: 'installOfficial'; agent: AgentKind }
    | { type: 'declineOfficial'; agent: AgentKind }
    | { type: 'move'; id: string; action: ConversationAction }
    | { type: 'cleanRemote' }
    | { type: 'relay'; action: RelayAction }
    | { type: 'relayDomain'; domain: string }
    | { type: 'showLog' }
    | { type: 'close' };

/** State of the conversation history move performed in this window. Kept so the result can still be shown after the folder disappears from the local machine. */
export interface ConversationRun {
    status: Exclude<ConversationStatus, 'pending'>;
    percent?: number;
    message?: string;
}

/** Conversation history group used to build the setup page (one agent, one remote folder). */
export interface ConversationInput {
    id: string;
    agent: AgentKind;
    /** Old shadow name (hash of remote host and path). */
    shadowKey: string;
    /** Original remote folder. undefined if there is no old session info. */
    origin: RemoteFolder | undefined;
    chats: number;
    bytes: number;
    lastModifiedMs: number;
    settled: boolean;
    run: ConversationRun | undefined;
}

/** Setup page input. */
export interface WizardInput {
    legacy: LegacyStatus;
    /** If this window is an old Airlock workspace, its remote folder. */
    legacyWorkspace: RemoteFolder | undefined;
    /** Remote folders opened in this window. */
    remoteFolders: RemoteFolder[];
    conversations: ConversationInput[];
    official: OfficialStatus;
    relay: RelayStatus;
    /** Remote folders (old shadow names) whose folder to move to on this window's host was not found. */
    missingFolders: readonly string[];
    /** Remote folders (old shadow names) whose chats the user keeps on this computer. */
    keptLocal: readonly string[];
}

/** Request left when opening a remote folder to move from another window. The window that opens that folder continues moving its conversations. */
export interface PendingMove {
    /** Remote folder ID (old shadow name). */
    id: string;
    folder: RemoteFolder;
    requestedAt: number;
}

/** Status bar item. */
export interface StatusSummary {
    text: string;
    tooltip: string;
    warning: boolean;
}
