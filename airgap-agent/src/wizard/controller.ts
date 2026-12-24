/**
 * Setup page boundary. Reports pending tasks in the status bar and shows the setup page once per VS Code session.
 *
 * The page is drawn from the old Airlock state (LegacyGuard) and the conversation history left on the local machine (ClaudeMigration, CodexMigration).
 * In a remote window, once the remote extension is ready it also checks for old Airlock leftovers on the remote host and whether the official extensions (Claude Code, Codex) are installed.
 * Conversation history is shown per remote folder, and one button moves that folder's Claude Code and Codex conversations in turn.
 * Conversation history can be moved only from a window that opened that remote folder (remote files can be written only from a window connected to that remote host).
 * For another remote folder's history, that folder is opened in a new window and a move request file is left so that window continues the move.
 */

import { randomBytes } from 'node:crypto';
import * as path from 'node:path';

import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import type { ClaudeMigration, FoundConversations } from '../claude-code/migration/controller';
import type { CodexMigration, FoundCodexConversations } from '../codex/migration/controller';
import type { MigrationProgress, MigrationResult, MoveOptions } from '../core/migration/model';
import { hostLabel } from '../core/remote';
import type { RemoteFolder } from '../core/remote';
import type { LegacyGuard } from '../legacy/controller';
import type { LegacySession } from '../legacy/model';
import type { RelayController } from '../relay/controller';
import { legacyWorkspaceRemote } from '../legacy/service';
import type { OfficialExtensions } from '../official/controller';
import { waitForRemoteExtension } from '../setup/controller';
import * as adapter from './adapter';
import type { WindowRemoteFolder } from './adapter';
import type { AgentKind, ConversationInput, ConversationRun, ConversationStatus, RelayAction, WizardInput, WizardView } from './model';
import { renderWizardPage } from './page';
import { agentsWaitingForExtension, buildWizardView, folderHere, groupByFolder, moveTargetHere, folderOnThisHost, hasWorkOnlyHere, isNewRun, isOpenInput, matchPendingMove, needsAttention, parseWizardRequest, retentionWarning, sameFolderOtherHost, shouldResetShownMarker, statusSummary } from './service';

/** Command that opens the setup page. Also declared in package.json. */
export const OPEN_SETUP_COMMAND = 'airgapAgent.openSetup';
const VIEW_TYPE = 'airgapAgent.setup';
const PANEL_TITLE = 'Airgap Agent Setup';
const HEARTBEAT_DIR = 'windows';
const SHOWN_MARKER_FILE = 'setup-shown';
const PENDING_MOVE_FILE = 'pending-move.json';
const MEDIA_DIR = 'media';
const ICON_FILE = 'icon.png';
const HEARTBEAT_INTERVAL_MS = 60_000;
/** If another window marked itself alive within this time, it is treated as the same VS Code session. Three times the refresh interval. */
const ALIVE_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** Window markers older than this are treated as left by a window that exited abnormally and are removed. */
const DISCARD_MS = 24 * 60 * 60 * 1000;
/** How long a move request stays valid. Prevents a request whose window never opened because of a remote connection failure from running later. */
const PENDING_MOVE_MAX_AGE_MS = 10 * 60 * 1000;
/** Wait before restoring buttons if the window is still unchanged after opening another folder from it (opening was canceled). */
const STAY_CHECK_MS = 15_000;
/** Minimum interval for sending progress to the view. */
const PROGRESS_INTERVAL_MS = 200;
const NONCE_BYTES = 16;
const NONCE_ENCODING = 'base64';
const PERCENT = 100;
const STATUS_PRIORITY = 100;
const STATUS_WARNING_BACKGROUND = 'statusBarItem.warningBackground';
const MOVE_ACTION = 'Move';
const MOVE_ANYWAY_ACTION = 'Move Anyway';
const GONE_MESSAGE = 'These chats are no longer on this computer.';
const REMOTE_NOT_READY_MESSAGE = 'The remote extension did not respond. Reload the window and try again.';
const OPEN_CLAUDE_SETTINGS_ACTION = 'Open Claude Code Settings';
const PICK_BACKUP_TITLE = 'Choose a folder on this computer for backup copies of the moved chats';
const PICK_BACKUP_LABEL = 'Use This Folder';
const CLEAN_UP_ACTION = 'Clean Up';

export class SetupWizard implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, STATUS_PRIORITY);
    /** Move state progressed in this window (per group ID). */
    private readonly runs = new Map<string, ConversationRun>();
    /** Remote folders (old shadow names) whose folder to move to on this window's host was not found at the last check. */
    private readonly missingFolders = new Set<string>();
    /** Remote folders whose move the user started from a card that already said the folder is missing. Used once by the next move of that folder. */
    private readonly acknowledgedMissing = new Set<string>();
    /** Groups whose move has started. Keeps showing the result even if they disappear from the local machine after moving. */
    private readonly started = new Map<string, ConversationInput>();
    private readonly storageDir: string;
    private panel: vscode.WebviewPanel | undefined;
    private found: FoundConversations[] = [];
    private codexFound: FoundCodexConversations[] = [];
    private autoOpenDecided = false;
    /** The setup page was shown from this window because of something only this window can do. Shown only once per window. */
    private openedForWorkHere = false;
    private lastProgressAt = 0;

    constructor(private readonly context: vscode.ExtensionContext, private readonly legacy: LegacyGuard, private readonly migration: ClaudeMigration, private readonly codex: CodexMigration, private readonly relay: RelayController, private readonly official: OfficialExtensions) {
        this.storageDir = context.globalStorageUri.fsPath;
        this.statusItem.command = OPEN_SETUP_COMMAND;
        this.disposables.push(this.statusItem);
    }

    /** Starts. Checks whether this is a new VS Code session, then resumes a move request or shows the setup page if needed. */
    async start(): Promise<void> {
        await this.startHeartbeat();
        this.disposables.push(
            this.legacy.onDidChange(() => this.render()),
            // The relay state can be decided after the remote extension is ready (restart needed, etc.), so re-check whether to show automatically when it changes.
            this.relay.onDidChange(() => {
                this.render();
                void this.maybeAutoOpen();
            }),
            this.relay.onDidAskForSetup(() => this.open()),
            // The remote state is known only after the remote extension is ready, so re-check whether to show automatically when it changes.
            this.official.onDidChange(() => {
                this.render();
                void this.maybeAutoOpen();
            }),
            vscode.window.onDidChangeWindowState((state) => (state.focused ? void this.onFocus() : undefined)),
            vscode.workspace.onDidChangeWorkspaceFolders(() => void this.rescan()),
        );
        void this.inspectRemote();
        await this.rescan();
        if (await this.takePendingMove()) {
            return;
        }
        if (await this.relay.takeSetupReopen()) {
            logger().info('opening the setup page (the remote server restarted for the relay)');
            this.open();
            return;
        }
        await this.maybeAutoOpen();
    }

    /** Opens the setup page. If already open, brings it to the front. */
    open(): void {
        // The user may have installed an official extension directly from the Extensions view, so ask for the remote state again.
        void this.official.refresh();
        if (this.panel) {
            this.panel.reveal();
            return;
        }
        const panel = vscode.window.createWebviewPanel(VIEW_TYPE, PANEL_TITLE, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
        panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, MEDIA_DIR, ICON_FILE);
        panel.webview.html = renderWizardPage(randomBytes(NONCE_BYTES).toString(NONCE_ENCODING));
        panel.webview.onDidReceiveMessage((message) => void this.onRequest(message), undefined, this.disposables);
        panel.onDidDispose(() => (this.panel = undefined), undefined, this.disposables);
        this.panel = panel;
    }

    dispose(): void {
        this.panel?.dispose();
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }

    private async startHeartbeat(): Promise<void> {
        const dir = path.join(this.storageDir, HEARTBEAT_DIR);
        const id = adapter.windowId();
        try {
            if (isNewRun((await adapter.otherWindows(dir, id, DISCARD_MS)).map((mark) => mark.time), Date.now(), ALIVE_MS)) {
                // No other window has this extension enabled. This is a new VS Code session, so remove the shown marker from the previous session so the page can be shown again.
                // A window restored together may have shown it in the meantime, so re-read the alive windows right before removing.
                const marker = this.shownMarkerFile();
                const claimer = await adapter.readShownMarker(marker);
                const now = Date.now();
                const alive = (await adapter.otherWindows(dir, id, DISCARD_MS)).filter((mark) => now - mark.time < ALIVE_MS).map((mark) => mark.id);
                if (shouldResetShownMarker(claimer, alive) && (await adapter.readShownMarker(marker)) === claimer) {
                    await adapter.deleteFile(marker);
                }
            }
            const heartbeat = new adapter.WindowHeartbeat(dir, id, HEARTBEAT_INTERVAL_MS);
            this.disposables.push(heartbeat);
            await heartbeat.start();
        } catch (err) {
            logger().warn(`window tracking failed: ${err}`);
        }
    }

    private async onFocus(): Promise<void> {
        void this.official.refresh();
        await this.rescan();
        if (!(await this.takePendingMove())) {
            await this.maybeAutoOpen();
        }
    }

    /**
     * Shows the page if no window has shown it in this session yet and there is something to do. The window with focus shows it.
     * If there is something only this window can do, it is shown once from this window even if another window showed it.
     * Pending tasks can appear later (for example after the remote check finishes), so this window's decision is finalized only when there is a pending task.
     */
    private async maybeAutoOpen(): Promise<void> {
        if (!vscode.window.state.focused) {
            return;
        }
        const view = this.view();
        if (!this.openedForWorkHere && hasWorkOnlyHere(view)) {
            this.openedForWorkHere = true;
            this.autoOpenDecided = true;
            // If there is no marker for this session yet, this window takes it so another window does not show the page again.
            await adapter.claimShownMarker(this.shownMarkerFile(), adapter.windowId()).catch(() => false);
            logger().info('opening the setup page (work that only this window can do)');
            this.open();
            return;
        }
        if (this.autoOpenDecided || !needsAttention(view)) {
            return;
        }
        this.autoOpenDecided = true;
        try {
            if (await adapter.claimShownMarker(this.shownMarkerFile(), adapter.windowId())) {
                logger().info('opening the setup page (first window of this VS Code run)');
                this.open();
            }
        } catch (err) {
            logger().warn(`could not decide whether to open the setup page: ${err}`);
        }
    }

    /** Continues the move if another window left a move request while opening this window's remote folder. true if it was taken over. */
    private async takePendingMove(): Promise<boolean> {
        const file = path.join(this.storageDir, PENDING_MOVE_FILE);
        const pending = await adapter.readPendingMove(file);
        const folders = adapter.remoteFolders();
        const folder = matchPendingMove(pending, folders, Date.now(), PENDING_MOVE_MAX_AGE_MS);
        if (!pending || !folder) {
            return false;
        }
        await adapter.deleteFile(file);
        logger().info(`continuing the move requested for ${pending.id}`);
        this.open();
        void this.runFolder(pending.id, folder);
        return true;
    }

    /**
     * Waits for the remote extension to be ready, then checks whether the official extensions are installed on the remote host and whether old Airlock leftovers remain.
     * The host name comes from the remote folder opened in this window. Old Airlock leftovers are checked only when a remote folder is open.
     * If the remote extension does not become ready, the install step shows the reason, and the state is asked again when the window gains focus or the page opens.
     */
    private async inspectRemote(): Promise<void> {
        const authority = adapter.remoteFolders()[0]?.authority;
        const host = authority ? hostLabel(authority) : undefined;
        const readiness = await waitForRemoteExtension(this.context);
        if (!readiness.ready || !readiness.inventory) {
            this.official.unavailable(host, readiness.reason ?? REMOTE_NOT_READY_MESSAGE);
            return;
        }
        this.official.update(host, readiness.inventory.official);
        if (host) {
            await this.legacy.inspectRemote(host, readiness.inventory.legacy);
        }
        await this.maybeAutoOpen();
    }

    /** Removes old Airlock leftovers on the remote host after confirmation. Warns that old Airlock on another machine using the same remote account may stop. */
    private async cleanRemoteLegacy(): Promise<void> {
        const step = this.view().remoteLegacy;
        if (!step || step.busy) {
            this.render();
            return;
        }
        const targets = [...step.extensions, ...(step.dataPath ? [`${step.dataPath} (${step.dataSize})`] : [])];
        const stops = step.orphaned > 0 ? ' It also stops the old Codex server left running there.' : '';
        const confirmed = await adapter.confirm(`Clean up the old Airlock on ${step.host}?`, `This removes ${targets.join(' and ')}.${stops} If another computer still uses the old Airlock with this host, it stops working there.`, CLEAN_UP_ACTION);
        if (!confirmed) {
            this.render();
            return;
        }
        await this.legacy.cleanRemote();
    }

    private async rescan(): Promise<void> {
        try {
            this.found = await this.migration.findLocal();
        } catch (err) {
            logger().warn(`could not look for old Claude Code conversations: ${err}`);
        }
        try {
            this.codexFound = await this.codex.findLocal();
        } catch (err) {
            logger().warn(`could not look for old Codex conversations: ${err}`);
        }
        this.render();
        await this.checkFolders();
    }

    /**
     * Checks whether the folder each card moves to on this window's host still exists, so that a missing folder is explained on the card before the user clicks.
     * Only FileNotFound counts as missing (see isMissingFolder). Cards that can be moved only by opening a folder on another host are checked in that window.
     */
    private async checkFolders(): Promise<void> {
        const folders = adapter.remoteFolders();
        const missing = new Set<string>();
        for (const [shadowKey, group] of groupByFolder(this.conversationInputs().filter(isOpenInput))) {
            const target = moveTargetHere({ shadowKey, origin: group.find((input) => input.origin)?.origin }, folders);
            if (target && (await adapter.isMissingFolder(adapter.remoteFolderUri(target)))) {
                missing.add(shadowKey);
            }
        }
        if (missing.size === this.missingFolders.size && [...missing].every((id) => this.missingFolders.has(id))) {
            return;
        }
        this.missingFolders.clear();
        missing.forEach((id) => this.missingFolders.add(id));
        this.render();
    }

    private conversationInputs(): ConversationInput[] {
        const inputs = new Map<string, ConversationInput>();
        for (const { conversations, settled } of this.found) {
            const id = conversations.localDir;
            inputs.set(id, { id, agent: 'claude', shadowKey: conversations.shadowKey, origin: originOf(conversations.session), chats: conversations.conversationCount, bytes: conversations.totalBytes, lastModifiedMs: conversations.lastModifiedMs, settled, run: this.runs.get(id) });
        }
        for (const { conversations, settled } of this.codexFound) {
            const id = conversations.id;
            inputs.set(id, { id, agent: 'codex', shadowKey: conversations.shadowKey, origin: originOf(conversations.session), chats: conversations.threads.length, bytes: conversations.totalBytes, lastModifiedMs: conversations.lastModifiedMs, settled, run: this.runs.get(id) });
        }
        for (const [id, input] of this.started) {
            if (!inputs.has(id)) {
                inputs.set(id, { ...input, run: this.runs.get(id) });
            }
        }
        return [...inputs.values()];
    }

    private input(): WizardInput {
        return { legacy: this.legacy.status(), legacyWorkspace: legacyWorkspaceRemote(adapter.workspaceFolderInfos()), remoteFolders: adapter.remoteFolders(), conversations: this.conversationInputs(), official: this.official.status(), relay: this.relay.status(), missingFolders: [...this.missingFolders], keptLocal: adapter.keptLocalFolders(this.context) };
    }

    private view(): WizardView {
        return buildWizardView(this.input());
    }

    /** Redraws the status bar and the open setup page with the current state. */
    private render(): void {
        const view = this.view();
        const summary = statusSummary(view);
        if (summary) {
            this.statusItem.text = summary.text;
            this.statusItem.tooltip = summary.tooltip;
            this.statusItem.backgroundColor = summary.warning ? new vscode.ThemeColor(STATUS_WARNING_BACKGROUND) : undefined;
            this.statusItem.show();
        } else {
            this.statusItem.hide();
        }
        void this.panel?.webview.postMessage({ type: 'view', view });
    }

    private async onRequest(raw: unknown): Promise<void> {
        const request = parseWizardRequest(raw);
        if (!request) {
            logger().warn('ignored an unknown message from the setup page');
            return;
        }
        switch (request.type) {
            case 'ready':
                this.render();
                break;
            case 'removeLegacy':
                await this.legacy.removeLegacyExtensions();
                break;
            case 'reload':
                await this.reload();
                break;
            case 'installOfficial':
                await this.official.install(request.agent);
                break;
            case 'declineOfficial':
                await this.official.decline(request.agent);
                break;
            case 'move':
                await this.handleMove(request.id, request.action);
                break;
            case 'cleanRemote':
                await this.cleanRemoteLegacy();
                break;
            case 'relay':
                await this.handleRelay(request.action);
                break;
            case 'relayDomain':
                await this.relay.relayDomain(request.domain);
                this.render();
                break;
            case 'showLog':
                logger().show();
                break;
            case 'close':
                this.panel?.dispose();
                break;
        }
    }

    private async handleRelay(action: RelayAction): Promise<void> {
        switch (action) {
            case 'turnOn':
                await this.relay.turnOn();
                break;
            case 'turnOff':
                await this.relay.turnOff();
                break;
            case 'restart':
                await this.relay.restart();
                break;
            case 'newPort':
                await this.relay.useAnotherPort();
                break;
            case 'editDomains':
                await this.relay.editDomains();
                break;
            case 'decline':
                await this.relay.decline();
                break;
        }
        // Restore the buttons even if the state is unchanged after the confirmation was closed.
        this.render();
    }

    /** Reloads the window. For an old Airlock workspace window, opens the remote folder in this window. */
    private async reload(): Promise<void> {
        const legacyWorkspace = legacyWorkspaceRemote(adapter.workspaceFolderInfos());
        const folder = legacyWorkspace ? adapter.remoteFolders().find((item) => item.authority === legacyWorkspace.authority && item.path === legacyWorkspace.path) : undefined;
        if (folder) {
            await adapter.openRemoteFolder(folder.uri, false);
            return;
        }
        await adapter.reloadWindow();
    }

    /** Groups from a remote folder (old shadow name) that have not been moved yet or failed. */
    private openInputs(folderId: string): ConversationInput[] {
        return this.conversationInputs().filter((input) => input.shadowKey === folderId && isOpenInput(input));
    }

    private async handleMove(id: string, action: string): Promise<void> {
        const view = this.view().conversations.items.find((item) => item.id === id);
        const inputs = this.openInputs(id);
        if (!view || inputs.length === 0 || !view.actions.some((allowed) => allowed === action)) {
            // The state changed after the view was drawn. Redraw with the latest state.
            this.render();
            return;
        }
        if (action === 'keepLocal') {
            await this.keepLocal(id);
            return;
        }
        if (this.missingFolders.has(id)) {
            // The card said the folder is missing, so the move goes on without asking again.
            this.acknowledgedMissing.add(id);
        }
        const origin = inputs.find((input) => input.origin)?.origin;
        const folders = adapter.remoteFolders();
        if (action === 'moveHere') {
            const folder = folderHere({ shadowKey: id, origin }, folders);
            if (folder) {
                await this.runFolder(id, folder);
            }
        } else if (action === 'moveOnThisHost' && origin) {
            await this.moveOnThisHost(id, origin, folders);
        } else if (action === 'moveToThisHost' && origin) {
            await this.moveToThisHost(id, origin, folders);
        } else if (action === 'openAndMove' && origin) {
            await this.openHereAndMove(id, origin, inputs);
        }
    }

    /** Moves from this window using the original folder on a host with the same connection name, without opening that folder. */
    private async moveOnThisHost(folderId: string, origin: RemoteFolder, folders: WindowRemoteFolder[]): Promise<void> {
        const host = folderOnThisHost(origin, folders);
        if (!host) {
            return;
        }
        const target: RemoteFolder = { authority: host.authority, path: origin.path };
        await this.runFolder(folderId, { ...target, uri: adapter.remoteFolderUri(target) });
    }

    /**
     * Opens the original remote folder in this window, and the reopened window continues the move (pending-move.json).
     * If the window stays the same (the user canceled, for example because of unsaved files), the buttons are restored shortly after.
     */
    private async openHereAndMove(folderId: string, origin: RemoteFolder, inputs: ConversationInput[]): Promise<void> {
        await adapter.writePendingMove(path.join(this.storageDir, PENDING_MOVE_FILE), { id: folderId, folder: origin, requestedAt: Date.now() });
        const before = new Map(inputs.map((input) => [input.id, this.runs.get(input.id)]));
        for (const input of inputs) {
            this.runs.set(input.id, { status: 'opening' });
        }
        this.render();
        await adapter.openRemoteFolder(adapter.remoteFolderUri(origin), false);
        const timer = setTimeout(() => this.restoreRuns(before, 'opening'), STAY_CHECK_MS);
        this.disposables.push({ dispose: () => clearTimeout(timer) });
    }

    /** Moves to this window, which opened the same path under a different connection name. It may be a different server, so confirmation is requested. */
    private async moveToThisHost(folderId: string, origin: RemoteFolder, folders: WindowRemoteFolder[]): Promise<void> {
        const folder = sameFolderOtherHost({ shadowKey: folderId, origin }, folders);
        if (!folder) {
            return;
        }
        const from = hostLabel(origin.authority);
        const to = hostLabel(folder.authority);
        const confirmed = await adapter.confirm(`Move these chats to ${to}?`, `They came from ${from}:${origin.path}. Continue only if ${from} and ${to} are names for the same server; otherwise the conversations end up on a different machine.`, MOVE_ACTION);
        if (confirmed) {
            await this.runFolder(folderId, folder);
        } else {
            this.render();
        }
    }

    /**
     * Moves the remaining groups (Claude Code, Codex) from one remote folder to that remote folder in turn, after confirmation.
     * While confirming, the card is shown as moving so its buttons are hidden. If the user cancels, it returns to the previous state.
     */
    private async runFolder(folderId: string, folder: WindowRemoteFolder): Promise<void> {
        const inputs = this.openInputs(folderId);
        if (inputs.length === 0) {
            return;
        }
        const before = new Map(inputs.map((input) => [input.id, this.runs.get(input.id)]));
        for (const input of inputs) {
            this.runs.set(input.id, { status: 'moving', percent: 0 });
        }
        this.render();
        let prepared: Preparation;
        try {
            prepared = await this.prepareMove(folderId, inputs, folder);
        } catch (err) {
            logger().error(`preparing to move chats for ${folder.authority}:${folder.path} failed: ${err}`);
            prepared = { move: false, message: err instanceof Error ? err.message : String(err) };
        }
        if (!prepared.move) {
            if (prepared.message === undefined) {
                this.restoreRuns(before, 'moving');
                return;
            }
            for (const input of inputs) {
                this.runs.set(input.id, { status: 'failed', message: prepared.message });
            }
            this.render();
            return;
        }
        await this.setKeptLocal(folderId, false);
        // Groups that wait for their official extension on this host go back to their previous state; the setup page asks to install it first.
        const waiting = inputs.filter((input) => prepared.waiting.includes(input.agent));
        if (waiting.length > 0) {
            logger().info(`not moving ${waiting.map((input) => input.agent).join(', ')} chats for ${folder.authority}:${folder.path} until the official extension is installed there`);
            this.restoreRuns(new Map(waiting.map((input) => [input.id, before.get(input.id)])), 'moving');
        }
        for (const input of inputs.filter((item) => !waiting.includes(item))) {
            await this.runMove(input, folder, prepared.options);
        }
    }

    /**
     * Before moving, checks in turn the remote folder, remote extension, official extensions the move needs, Claude Code retention period, and backup folder.
     * waiting in the result lists agents whose groups are not moved because their official extension is missing on this host.
     */
    private async prepareMove(folderId: string, inputs: ConversationInput[], folder: WindowRemoteFolder): Promise<Preparation> {
        if (!(await this.folderReadyForMove(folderId, folder))) {
            return { move: false };
        }
        const readiness = await waitForRemoteExtension(this.context);
        if (!readiness.ready) {
            return { move: false, message: readiness.reason };
        }
        const waiting = readiness.inventory ? agentsWaitingForExtension(readiness.inventory.official) : [];
        if (inputs.every((input) => waiting.includes(input.agent))) {
            logger().info(`not moving chats for ${folder.authority}:${folder.path} until the official extension is installed there`);
            return { move: false };
        }
        const claude = inputs.find((input) => input.agent === 'claude');
        if (claude && !(await this.confirmRetention(claude, folder))) {
            return { move: false };
        }
        const backup = await this.prepareBackup();
        return backup.move ? { ...backup, waiting } : backup;
    }

    /**
     * true if the move can go on: the folder exists, or the user started the move from a card that already said the folder is missing.
     * Otherwise the move stops without a dialog, and the card explains that the folder is missing and offers Move Anyway and Keep on This Computer.
     * This happens when the folder was opened from another window ([Open Here and Move]) or was deleted after the last check.
     * Conversation history is found by folder path, so it can be moved even if the folder is missing, and shows up if the folder is created again at that path.
     */
    private async folderReadyForMove(folderId: string, folder: WindowRemoteFolder): Promise<boolean> {
        const acknowledged = this.acknowledgedMissing.delete(folderId);
        if (!(await adapter.isMissingFolder(folder.uri))) {
            this.missingFolders.delete(folderId);
            return true;
        }
        this.missingFolders.add(folderId);
        if (acknowledged) {
            logger().info(`moving chats for ${folder.authority}:${folder.path}, which does not exist on the remote host`);
            return true;
        }
        logger().info(`${folder.authority}:${folder.path} does not exist on the remote host; the setup page asks what to do`);
        return false;
    }

    /** Keeps the chats of a remote folder on this computer. They are no longer a pending task, and the card can still move them. */
    private async keepLocal(folderId: string): Promise<void> {
        await this.setKeptLocal(folderId, true);
        this.render();
    }

    /** Records or clears the choice to keep a remote folder's chats on this computer. */
    private async setKeptLocal(folderId: string, kept: boolean): Promise<void> {
        const list = adapter.keptLocalFolders(this.context);
        if (list.includes(folderId) === kept) {
            return;
        }
        await adapter.saveKeptLocalFolders(this.context, kept ? [...list, folderId] : list.filter((id) => id !== folderId));
        logger().info(kept ? `keeping the chats of ${folderId} on this computer` : `moving the chats of ${folderId} that were kept on this computer`);
    }

    /**
     * If some conversations have not been used for longer than the remote Claude Code deletes at startup, reports it and asks whether to move anyway.
     * Claude settings are not changed. It only opens the settings file, and no move happens then.
     * If the retention period cannot be read, the move is not blocked. The same remote command is called again during the move, so any error shows up then.
     */
    private async confirmRetention(input: ConversationInput, folder: WindowRemoteFolder): Promise<boolean> {
        const item = this.found.find((entry) => entry.conversations.localDir === input.id);
        if (!item) {
            return true;
        }
        let check;
        try {
            check = await this.migration.checkRetention(item.conversations, folder.uri);
        } catch (err) {
            logger().warn(`could not read the Claude Code chat retention period on ${folder.authority}: ${err}`);
            return true;
        }
        logger().info(`Claude Code on ${folder.authority} keeps chats for ${check.retention.days} days (${check.retention.source}); ${check.expired} of ${check.total} chats to move are older`);
        if (check.expired === 0) {
            return true;
        }
        const warning = retentionWarning(check, hostLabel(folder.authority));
        const actions = warning.settingsFile ? [MOVE_ANYWAY_ACTION, OPEN_CLAUDE_SETTINGS_ACTION] : [MOVE_ANYWAY_ACTION];
        const choice = await adapter.choose(warning.message, warning.detail, actions);
        if (choice === MOVE_ANYWAY_ACTION) {
            logger().info(`moving ${check.expired} chat(s) older than the retention period of ${folder.authority}`);
            return true;
        }
        if (choice === OPEN_CLAUDE_SETTINGS_ACTION && warning.settingsFile) {
            try {
                await adapter.openRemoteFile(folder.uri.with({ path: warning.settingsFile }));
            } catch (err) {
                logger().warn(`could not open ${warning.settingsFile}: ${err}`);
            }
        }
        return false;
    }

    /**
     * If backup is on, determines the backup folder. If the folder is empty, asks the user to pick one and saves it to the settings.
     * If the folder cannot be determined or written, nothing is moved (a backup must exist before the local copy is deleted).
     */
    private async prepareBackup(): Promise<BackupPreparation> {
        const settings = adapter.backupSettings();
        if (!settings.enabled) {
            return { move: true, options: {} };
        }
        let folder = settings.folder;
        if (!folder && settings.raw.trim() !== '') {
            return { move: false, message: `The backup folder must be a full path on this computer (setting ${adapter.BACKUP_FOLDER_SETTING}): ${settings.raw}. The chats stay on this computer.` };
        }
        if (!folder) {
            folder = await adapter.pickLocalFolder(PICK_BACKUP_TITLE, PICK_BACKUP_LABEL);
            if (!folder) {
                return { move: false, message: 'Backup copies are turned on, but no backup folder was chosen. The chats stay on this computer.' };
            }
            await adapter.saveBackupFolder(folder);
            logger().info(`backup folder set to ${folder}`);
        }
        const problem = await adapter.checkWritableFolder(folder);
        if (problem) {
            return { move: false, message: `Cannot write to the backup folder ${folder}: ${problem}. The chats stay on this computer.` };
        }
        return { move: true, options: { backupRoot: folder } };
    }

    /** Moves one conversation history group to the remote folder. runFolder has already finished the remote extension readiness check and confirmations. */
    private async runMove(input: ConversationInput, folder: WindowRemoteFolder, options: MoveOptions): Promise<void> {
        const id = input.id;
        this.started.set(id, input);
        this.runs.set(id, { status: 'moving', percent: 0 });
        this.render();
        const onProgress = (progress: MigrationProgress): void => {
            this.runs.set(id, { status: 'moving', percent: Math.floor((progress.doneBytes * PERCENT) / Math.max(1, progress.totalBytes)) });
            const now = Date.now();
            if (now - this.lastProgressAt >= PROGRESS_INTERVAL_MS) {
                this.lastProgressAt = now;
                this.render();
            }
        };
        try {
            const result = await this.moveSource(input, folder, onProgress, options);
            this.runs.set(id, runOf(result, input.chats, hostLabel(folder.authority)));
        } catch (err) {
            logger().error(`moving ${id} failed: ${err}`);
            this.runs.set(id, { status: 'failed', message: err instanceof Error ? err.message : String(err) });
        }
        await this.rescan();
    }

    /** Returns groups set to busy back to their previous state. Groups whose state changed in the meantime are left as is. */
    private restoreRuns(before: Map<string, ConversationRun | undefined>, busy: ConversationStatus): void {
        for (const [id, run] of before) {
            if (this.runs.get(id)?.status !== busy) {
                continue;
            }
            if (run) {
                this.runs.set(id, run);
            } else {
                this.runs.delete(id);
            }
        }
        this.render();
    }

    /** Runs the move that matches the group's agent. */
    private async moveSource(input: ConversationInput, folder: WindowRemoteFolder, onProgress: (progress: MigrationProgress) => void, options: MoveOptions): Promise<MigrationResult> {
        if (input.agent === 'codex') {
            const item = this.codexFound.find((entry) => entry.conversations.id === input.id);
            if (!item) {
                throw new Error(GONE_MESSAGE);
            }
            return this.codex.move(item.conversations, folder.uri, onProgress, options);
        }
        const item = this.found.find((entry) => entry.conversations.localDir === input.id);
        if (!item) {
            throw new Error(GONE_MESSAGE);
        }
        return this.migration.move(item.conversations, folder.uri, onProgress, options);
    }

    private shownMarkerFile(): string {
        return path.join(this.storageDir, SHOWN_MARKER_FILE);
    }
}

/** Result of the checks before moving. If message is absent when not moving, the user canceled. */
/** A check that stopped the move. Without message, the groups go back to their previous state (for example the user canceled). */
type PreparationStop = { move: false; message?: string };
type BackupPreparation = { move: true; options: MoveOptions } | PreparationStop;
type Preparation = { move: true; options: MoveOptions; waiting: AgentKind[] } | PreparationStop;

/** Original remote folder of the old session info. undefined if unknown. */
function originOf(session: LegacySession | undefined): RemoteFolder | undefined {
    return session ? { authority: session.remoteAuthority, path: session.remotePath } : undefined;
}

/** Converts a move result into view state. */
function runOf(result: MigrationResult, chats: number, host: string): ConversationRun {
    if (result.failed.length > 0) {
        return { status: 'failed', message: `${result.failed.length} file(s) could not be moved and are still on this computer. Try again.` };
    }
    if (result.kept.length > 0) {
        return { status: 'kept', percent: PERCENT, message: `Moved to ${host}, except ${result.kept.length} file(s) that stayed on this computer because the remote host already has different files with the same names: ${result.kept.join(', ')}` };
    }
    return { status: 'moved', percent: PERCENT, message: `${chats} ${chats === 1 ? 'chat' : 'chats'} moved to ${host}.` };
}
