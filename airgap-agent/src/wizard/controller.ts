/**
 * 처음 실행 마법사 경계. 정리할 일이 남아 있으면 상태 표시줄에 알리고, VS Code 실행마다 한 번 마법사를 띄운다.
 *
 * 마법사는 옛 Airlock 상태(LegacyGuard)와 PC 에 남은 대화 기록(ClaudeMigration, CodexMigration)을 보고 그린다.
 * 원격 창에서는 원격 확장이 준비된 뒤 원격 호스트에 남은 옛 Airlock 흔적과 공식 확장(Claude Code, Codex) 설치 여부도 확인한다.
 * 대화 기록은 원격 폴더별로 보여 주고, 버튼 하나로 그 폴더의 Claude Code·Codex 대화를 차례로 옮긴다.
 * 대화 기록은 그 원격 폴더를 연 창에서만 옮길 수 있다(원격 파일은 그 원격에 연결된 창에서만 쓸 수 있다).
 * 다른 원격 폴더의 기록은 그 폴더를 새 창으로 열고, 이전 요청 파일을 남겨 그 창이 이어서 옮기게 한다.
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
import type { ConversationInput, ConversationRun, ConversationStatus, RelayAction, WizardInput, WizardView } from './model';
import { renderWizardPage } from './page';
import { buildWizardView, folderHere, folderOnThisHost, hasWorkOnlyHere, isNewRun, isOpenInput, matchPendingMove, needsAttention, parseWizardRequest, retentionWarning, sameFolderOtherHost, shouldResetShownMarker, statusSummary } from './service';

/** 마법사를 여는 명령. package.json 에도 선언되어 있다. */
export const OPEN_SETUP_COMMAND = 'airgapAgent.openSetup';
const VIEW_TYPE = 'airgapAgent.setup';
const PANEL_TITLE = 'Airgap Agent Setup';
const HEARTBEAT_DIR = 'windows';
const SHOWN_MARKER_FILE = 'setup-shown';
const PENDING_MOVE_FILE = 'pending-move.json';
const MEDIA_DIR = 'media';
const ICON_FILE = 'icon.png';
const HEARTBEAT_INTERVAL_MS = 60_000;
/** 다른 창이 이 시간 안에 살아 있다고 표시했으면 같은 VS Code 실행으로 본다. 갱신 주기의 세 배다. */
const ALIVE_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** 이보다 오래된 창 표시는 비정상 종료한 창의 것으로 보고 지운다. */
const DISCARD_MS = 24 * 60 * 60 * 1000;
/** 이전 요청이 유효한 시간. 원격 연결에 실패해 창이 열리지 않은 요청이 나중에 실행되지 않게 한다. */
const PENDING_MOVE_MAX_AGE_MS = 10 * 60 * 1000;
/** 이 창에서 다른 폴더를 연 뒤 창이 그대로 남아 있으면(열기를 취소함) 버튼을 되살리기까지 기다리는 시간. */
const STAY_CHECK_MS = 15_000;
/** 진행 상황을 화면에 보내는 최소 간격. */
const PROGRESS_INTERVAL_MS = 200;
const NONCE_BYTES = 16;
const NONCE_ENCODING = 'base64';
const PERCENT = 100;
const STATUS_PRIORITY = 100;
const STATUS_WARNING_BACKGROUND = 'statusBarItem.warningBackground';
const MOVE_ACTION = 'Move';
const MOVE_ANYWAY_ACTION = 'Move Anyway';
const GONE_MESSAGE = 'These chats are no longer on this computer.';
const OPEN_CLAUDE_SETTINGS_ACTION = 'Open Claude Code Settings';
const PICK_BACKUP_TITLE = 'Choose a folder on this computer for backup copies of the moved chats';
const PICK_BACKUP_LABEL = 'Use This Folder';
const CLEAN_UP_ACTION = 'Clean Up';

export class SetupWizard implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, STATUS_PRIORITY);
    /** 이 창에서 진행한 이전 상태(묶음 ID 별). */
    private readonly runs = new Map<string, ConversationRun>();
    /** 옮기기 시작한 묶음. 옮긴 뒤 PC 에서 사라져도 결과를 보여 준다. */
    private readonly started = new Map<string, ConversationInput>();
    private readonly storageDir: string;
    private panel: vscode.WebviewPanel | undefined;
    private found: FoundConversations[] = [];
    private codexFound: FoundCodexConversations[] = [];
    private autoOpenDecided = false;
    /** 이 창에서만 할 수 있는 일 때문에 이 창에서 마법사를 띄웠다. 창마다 한 번만 띄운다. */
    private openedForWorkHere = false;
    private lastProgressAt = 0;

    constructor(private readonly context: vscode.ExtensionContext, private readonly legacy: LegacyGuard, private readonly migration: ClaudeMigration, private readonly codex: CodexMigration, private readonly relay: RelayController, private readonly official: OfficialExtensions) {
        this.storageDir = context.globalStorageUri.fsPath;
        this.statusItem.command = OPEN_SETUP_COMMAND;
        this.disposables.push(this.statusItem);
    }

    /** 시작한다. 새 VS Code 실행인지 확인하고, 이전 요청을 이어받거나 필요하면 마법사를 띄운다. */
    async start(): Promise<void> {
        await this.startHeartbeat();
        this.disposables.push(
            this.legacy.onDidChange(() => this.render()),
            // 중계 상태는 원격 확장이 준비된 뒤에 정해질 수 있으므로(다시 시작해야 함 등) 바뀔 때 자동으로 띄울지 다시 본다.
            this.relay.onDidChange(() => {
                this.render();
                void this.maybeAutoOpen();
            }),
            this.relay.onDidAskForSetup(() => this.open()),
            // 원격 상태는 원격 확장이 준비된 뒤에 알 수 있으므로, 바뀔 때 자동으로 띄울지 다시 본다.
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

    /** 마법사를 연다. 이미 열려 있으면 앞으로 가져온다. */
    open(): void {
        // 사용자가 확장 보기에서 공식 확장을 직접 설치했을 수 있으므로 원격 상태를 다시 묻는다.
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
                // 이 확장이 켜진 다른 창이 없다. 새 VS Code 실행이므로, 지난 실행에서 띄운 표시를 지워 다시 띄울 수 있게 한다.
                // 함께 복원된 창이 그사이 띄웠을 수 있으므로 지우기 직전에 살아 있는 창을 다시 읽는다.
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
     * 이번 실행에서 아직 아무 창도 띄우지 않았고 할 일이 있으면 띄운다. 포커스를 가진 창이 띄운다.
     * 이 창에서만 할 수 있는 일이 있으면 다른 창이 띄웠어도 이 창에서 한 번 띄운다.
     * 할 일은 나중에 생길 수 있으므로(원격 확인이 끝난 뒤 등) 할 일이 있을 때만 이 창의 판단을 끝낸다.
     */
    private async maybeAutoOpen(): Promise<void> {
        if (!vscode.window.state.focused) {
            return;
        }
        const view = this.view();
        if (!this.openedForWorkHere && hasWorkOnlyHere(view)) {
            this.openedForWorkHere = true;
            this.autoOpenDecided = true;
            // 이번 실행의 표시가 아직 없으면 이 창이 가져가 다른 창이 또 띄우지 않게 한다.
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

    /** 다른 창이 이 창의 원격 폴더를 열면서 남긴 이전 요청이 있으면 이어서 옮긴다. 이어받았으면 true. */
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
     * 원격 확장이 준비되기를 기다려 원격 호스트의 공식 확장 설치 여부와 남은 옛 Airlock 흔적을 확인한다.
     * 호스트 이름은 이 창이 연 원격 폴더에서 얻는다. 폴더를 열지 않은 원격 창은 확인하지 않는다.
     */
    private async inspectRemote(): Promise<void> {
        const authority = adapter.remoteFolders()[0]?.authority;
        if (!authority) {
            return;
        }
        const readiness = await waitForRemoteExtension(this.context);
        if (!readiness.ready || !readiness.inventory) {
            // 원격 확장이 아직 준비되지 않았다. 창을 다시 열면 다시 확인한다.
            return;
        }
        this.official.update(hostLabel(authority), readiness.inventory.official);
        await this.legacy.inspectRemote(hostLabel(authority), readiness.inventory.legacy);
        await this.maybeAutoOpen();
    }

    /** 원격 호스트의 옛 Airlock 흔적을 확인을 받고 지운다. 같은 원격 계정을 쓰는 다른 PC 의 옛 Airlock 이 멈출 수 있음을 알린다. */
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
        return { legacy: this.legacy.status(), legacyWorkspace: legacyWorkspaceRemote(adapter.workspaceFolderInfos()), remoteFolders: adapter.remoteFolders(), conversations: this.conversationInputs(), official: this.official.status(), relay: this.relay.status() };
    }

    private view(): WizardView {
        return buildWizardView(this.input());
    }

    /** 상태 표시줄과 열린 마법사를 현재 상태로 다시 그린다. */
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
        // 확인 창을 닫아 상태가 그대로여도 버튼을 되살린다.
        this.render();
    }

    /** 창을 다시 연다. 옛 Airlock 워크스페이스 창이면 원격 폴더를 이 창에서 연다. */
    private async reload(): Promise<void> {
        const legacyWorkspace = legacyWorkspaceRemote(adapter.workspaceFolderInfos());
        const folder = legacyWorkspace ? adapter.remoteFolders().find((item) => item.authority === legacyWorkspace.authority && item.path === legacyWorkspace.path) : undefined;
        if (folder) {
            await adapter.openRemoteFolder(folder.uri, false);
            return;
        }
        await adapter.reloadWindow();
    }

    /** 원격 폴더(옛 shadow 이름)에서 온 묶음 중 아직 옮기지 않았거나 실패한 것. */
    private openInputs(folderId: string): ConversationInput[] {
        return this.conversationInputs().filter((input) => input.shadowKey === folderId && isOpenInput(input));
    }

    private async handleMove(id: string, action: string): Promise<void> {
        const view = this.view().conversations.items.find((item) => item.id === id);
        const inputs = this.openInputs(id);
        if (!view || inputs.length === 0 || !view.actions.some((allowed) => allowed === action)) {
            // 화면이 그린 뒤 상태가 바뀌었다. 최신 상태로 다시 그린다.
            this.render();
            return;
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

    /** 같은 연결 이름의 호스트에 있는 원래 폴더로, 그 폴더를 열지 않고 이 창에서 옮긴다. */
    private async moveOnThisHost(folderId: string, origin: RemoteFolder, folders: WindowRemoteFolder[]): Promise<void> {
        const host = folderOnThisHost(origin, folders);
        if (!host) {
            return;
        }
        const target: RemoteFolder = { authority: host.authority, path: origin.path };
        await this.runFolder(folderId, { ...target, uri: adapter.remoteFolderUri(target) });
    }

    /**
     * 이 창에서 원래 원격 폴더를 열고, 다시 열린 창이 이어서 옮긴다(pending-move.json).
     * 창이 그대로 남으면(저장하지 않은 파일 등으로 사용자가 취소함) 잠시 뒤 버튼을 되살린다.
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

    /** 같은 경로를 다른 연결 이름으로 연 이 창으로 옮긴다. 다른 서버일 수 있으므로 확인을 받는다. */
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
     * 원격 폴더 하나에서 온 남은 묶음(Claude Code, Codex)을 확인을 거쳐 그 원격 폴더로 차례로 옮긴다.
     * 확인하는 동안 카드를 옮기는 중으로 두어 버튼을 감춘다. 사용자가 취소하면 전 상태로 되돌린다.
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
            prepared = await this.prepareMove(inputs, folder);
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
        for (const input of inputs) {
            await this.runMove(input, folder, prepared.options);
        }
    }

    /** 옮기기 전에 원격 폴더, 원격 확장, Claude Code 보관 기간, 백업 폴더를 차례로 확인한다. */
    private async prepareMove(inputs: ConversationInput[], folder: WindowRemoteFolder): Promise<Preparation> {
        if (!(await this.confirmMissingFolder(folder))) {
            return { move: false, message: `${folder.path} was not found on ${hostLabel(folder.authority)}. The chats stay on this computer until you move them.` };
        }
        const readiness = await waitForRemoteExtension(this.context);
        if (!readiness.ready) {
            return { move: false, message: readiness.reason };
        }
        const claude = inputs.find((input) => input.agent === 'claude');
        if (claude && !(await this.confirmRetention(claude, folder))) {
            return { move: false };
        }
        return this.prepareBackup();
    }

    /**
     * 원격에 폴더가 있으면 true. 없으면(지웠거나 이름을 바꿈) 그래도 옮길지 묻는다.
     * 대화 기록은 폴더 경로로 찾으므로 폴더가 없어도 옮길 수 있고, 그 경로에 폴더가 다시 생기면 보인다.
     */
    private async confirmMissingFolder(folder: WindowRemoteFolder): Promise<boolean> {
        if (!(await adapter.isMissingFolder(folder.uri))) {
            return true;
        }
        const host = hostLabel(folder.authority);
        const confirmed = await adapter.confirm(`${folder.path} was not found on ${host}.`, `Move its chats there anyway? Claude Code and Codex show them when a folder at this path is opened on ${host}. The copies on this computer are deleted once the move is checked.`, MOVE_ANYWAY_ACTION);
        if (confirmed) {
            logger().info(`moving chats for ${folder.authority}:${folder.path}, which does not exist on the remote host`);
        }
        return confirmed;
    }

    /**
     * 원격 Claude Code 가 시작할 때 지울 만큼 오래 쓰지 않은 대화가 있으면 알리고, 그래도 옮길지 묻는다.
     * Claude 설정은 바꾸지 않는다. 설정 파일을 열어 주기만 하고, 그때는 옮기지 않는다.
     * 보관 기간을 읽지 못하면 옮기기를 막지 않는다. 같은 원격 명령을 이전에서 다시 부르므로 오류는 그때 드러난다.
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
     * 백업이 켜져 있으면 백업 폴더를 정한다. 폴더가 비었으면 고르게 하고 설정에 저장한다.
     * 폴더를 정하지 못하거나 쓸 수 없으면 옮기지 않는다(로컬 사본을 지우기 전에 백업을 남겨야 하므로).
     */
    private async prepareBackup(): Promise<Preparation> {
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

    /** 대화 기록 묶음 하나를 원격 폴더로 옮긴다. 원격 확장 준비와 확인은 runFolder 가 끝냈다. */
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

    /** 바쁜 상태(busy)로 둔 묶음을 전 상태로 되돌린다. 그사이 상태가 바뀐 묶음은 그대로 둔다. */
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

    /** 묶음의 에이전트에 맞는 이전을 실행한다. */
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

/** 옮기기 전 확인 결과. 옮기지 않을 때 message 가 없으면 사용자가 취소한 것이다. */
type Preparation = { move: true; options: MoveOptions } | { move: false; message?: string };

/** 옛 세션 정보의 원래 원격 폴더. 모르면 undefined. */
function originOf(session: LegacySession | undefined): RemoteFolder | undefined {
    return session ? { authority: session.remoteAuthority, path: session.remotePath } : undefined;
}

/** 이전 결과를 화면 상태로 바꾼다. */
function runOf(result: MigrationResult, chats: number, host: string): ConversationRun {
    if (result.failed.length > 0) {
        return { status: 'failed', message: `${result.failed.length} file(s) could not be moved and are still on this computer. Try again.` };
    }
    if (result.kept.length > 0) {
        return { status: 'kept', percent: PERCENT, message: `Moved to ${host}, except ${result.kept.length} file(s) that stayed on this computer because the remote host already has different files with the same names: ${result.kept.join(', ')}` };
    }
    return { status: 'moved', percent: PERCENT, message: `${chats} ${chats === 1 ? 'chat' : 'chats'} moved to ${host}.` };
}
