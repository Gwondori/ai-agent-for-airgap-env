/**
 * 옛 Airlock 확인 경계. 이 확장이 켜질 때마다, 그리고 확장 목록·설정이 바뀔 때마다 확인한다.
 *
 * 1) 옛 확장 유무: 이 프로필에 옛 확장이 켜져 있으면 이 확장의 기능을 멈추고 제거를 요청한다(강제).
 *    옛 확장은 창이 열릴 때마다 공식 확장 설정을 옛 wrapper 로 되돌리고 원격 창을 옛 방식으로 바꾸기 때문이다.
 * 2) 남은 설정: 공식 확장 설정이 옛 wrapper 를 가리키면 묻지 않고 지운다. 옛 Airlock 이 만든 값이며, 남아 있으면
 *    원격에서 실행되는 공식 확장이 시작에 실패한다. 프로필·창이 달라 1) 이 보지 못하는 옛 확장이 다시 바꾸면 한 번 알린다.
 * 옛 저장소의 세션 메타데이터는 확인할 때마다 이 확장 저장소에 복사해 둔다. 옛 확장을 제거하면 VS Code 가 옛 저장소를 지운다.
 *
 * 알림은 임시 화면이다. 처음 실행 마법사가 생기면 그 화면으로 옮긴다.
 */

import * as path from 'node:path';

import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { uninstallExtension } from '../core/extensions';
import * as adapter from './adapter';
import type { LegacyExtension, SettingsCleanup } from './model';
import { isLegacyWrapper, LEGACY_CODEX_WRAPPER_STEM, legacyCodexConfigPath, legacyShadowsDir, legacyStorageRoots, mergeLegacySessions, needsSettingsCleanup, planSettingsCleanup } from './service';

/** 옛 확장을 제거하는 명령. package.json 에도 선언되어 있다. */
export const REMOVE_LEGACY_COMMAND = 'airgapAgent.removeLegacyAirlock';
/** 이 확장 저장소에 복사해 두는 옛 세션 목록 파일. */
const SAVED_SESSIONS_FILE = 'legacy-sessions.json';
const WINDOWS_PLATFORM = 'win32';
const MESSAGE_PREFIX = 'AI Agent for Airgap Env:';
const REMOVE_ACTION = 'Remove Old Airlock';
const RELOAD_ACTION = 'Reload Window';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const STATUS_TEXT = '$(warning) Old Airlock';
const STATUS_BACKGROUND = 'statusBarItem.warningBackground';
/** 상태 표시줄에서 오른쪽 항목들보다 앞에 두는 우선순위. */
const STATUS_PRIORITY = 100;

export class LegacyGuard implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly windows = process.platform === WINDOWS_PLATFORM;
    private statusItem: vscode.StatusBarItem | undefined;
    /** 이 창에서 설정을 한 번이라도 정리했는지. 정리한 뒤 다시 바뀌면 다른 창·프로필의 옛 확장 때문이다. */
    private cleanedSettings = false;
    private warnedOtherWindows = false;
    private blocked = false;

    constructor(private readonly context: vscode.ExtensionContext) {}

    /** 확인을 시작한다. 옛 확장이 없으면 true 를 반환하고, 있으면 기능을 멈추도록 false 를 반환한다. */
    async start(): Promise<boolean> {
        await this.saveLegacySessions();
        this.disposables.push(
            vscode.extensions.onDidChange(() => this.onExtensionsChanged()),
            vscode.workspace.onDidChangeConfiguration((event) => this.onConfigurationChanged(event)),
        );
        const legacy = adapter.installedLegacyExtensions();
        if (legacy.length > 0) {
            this.block(legacy);
            return false;
        }
        await this.cleanSettings();
        return true;
    }

    /** 옛 확장을 제거한다. 제거하기 직전에 세션 메타데이터를 한 번 더 복사한다. */
    async removeLegacyExtensions(): Promise<void> {
        const log = logger();
        const legacy = adapter.installedLegacyExtensions();
        if (legacy.length === 0) {
            void vscode.window.showInformationMessage(`${MESSAGE_PREFIX} the old Airlock extension is not installed in this profile.`);
            return;
        }
        await this.saveLegacySessions();
        const failed: string[] = [];
        for (const extension of legacy) {
            try {
                await uninstallExtension(extension.id);
                log.info(`uninstalled old extension ${extension.id} ${extension.version}`);
            } catch (err) {
                failed.push(extension.id);
                log.warn(`could not uninstall ${extension.id}: ${err}`);
            }
        }
        if (failed.length > 0) {
            void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} could not remove ${failed.join(', ')}. Uninstall it from the Extensions view.`);
            return;
        }
        // 제거한 확장은 창을 다시 열어야 내려간다. 다시 열면 시작 확인에서 설정을 정리한다.
        const choice = await vscode.window.showInformationMessage(`${MESSAGE_PREFIX} the old Airlock was removed. Reload the window to finish. Other open windows still run it until they are reloaded.`, RELOAD_ACTION);
        if (choice === RELOAD_ACTION) {
            await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
        }
    }

    dispose(): void {
        this.statusItem?.dispose();
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }

    /** 이 확장의 기능을 멈춘 상태를 알린다. */
    private block(legacy: LegacyExtension[]): void {
        this.blocked = true;
        const names = legacy.map((extension) => `${extension.id} ${extension.version}`).join(', ');
        logger().warn(`old extension installed (${names}); features are paused until it is removed`);
        if (!this.statusItem) {
            this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, STATUS_PRIORITY);
            this.statusItem.text = STATUS_TEXT;
            this.statusItem.command = REMOVE_LEGACY_COMMAND;
            this.statusItem.backgroundColor = new vscode.ThemeColor(STATUS_BACKGROUND);
        }
        this.statusItem.tooltip = `The old Airlock (${names}) is installed. AI Agent for Airgap Env is paused until it is removed. Click to remove it.`;
        this.statusItem.show();
        void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} the old Airlock extension (${names}) is still installed. It switches Claude Code and Codex back to the old mode, so this extension is paused until it is removed.`, REMOVE_ACTION).then((choice) => (choice === REMOVE_ACTION ? this.removeLegacyExtensions() : undefined));
    }

    private onExtensionsChanged(): void {
        const legacy = adapter.installedLegacyExtensions();
        if (legacy.length > 0 && !this.blocked) {
            // 이 창이 실행되는 동안 옛 확장이 설치되었다. 이미 시작한 기능은 창을 다시 열면 멈춘다.
            this.block(legacy);
            return;
        }
        if (legacy.length === 0 && this.statusItem) {
            this.statusItem.text = '$(sync) Reload to finish';
            this.statusItem.tooltip = 'The old Airlock was removed. Reload the window to start AI Agent for Airgap Env.';
            this.statusItem.command = RELOAD_WINDOW_COMMAND;
        }
    }

    private onConfigurationChanged(event: vscode.ConfigurationChangeEvent): void {
        if (this.blocked || !adapter.WATCHED_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
            return;
        }
        void this.cleanSettings();
    }

    /** 옛 wrapper 를 가리키는 공식 확장 설정을 지운다. 지울 것이 없으면 아무것도 하지 않는다. */
    private async cleanSettings(): Promise<void> {
        const log = logger();
        const settings = adapter.readAgentSettings();
        const codexCliPath = settings.codexExecutable !== undefined && isLegacyWrapper(settings.codexExecutable, LEGACY_CODEX_WRAPPER_STEM, this.windows) ? await adapter.readLegacyCodexCliPath(legacyCodexConfigPath(settings.codexExecutable, this.windows)) : undefined;
        const plan = planSettingsCleanup(settings, codexCliPath, this.windows);
        if (!needsSettingsCleanup(plan)) {
            return;
        }
        if (this.cleanedSettings && !this.warnedOtherWindows) {
            this.warnedOtherWindows = true;
            log.warn('the old wrapper settings came back after they were removed');
            void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} the Claude Code or Codex settings were changed back to the old Airlock wrapper. The old Airlock is still running in another VS Code window or profile. Remove it there and reload those windows.`);
        }
        const failed = await this.applySettingsCleanup(plan);
        this.cleanedSettings = true;
        if (failed.length > 0) {
            void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} could not remove the old Airlock wrapper from ${failed.join(', ')}. Remove it in Settings (JSON).`);
            return;
        }
        const kept = plan.previousCliPaths.length > 0 ? ` Your own CLI (${plan.previousCliPaths.join(', ')}) was not put back, because a local path in these settings also reaches remote windows, where it does not exist.` : '';
        const choice = await vscode.window.showInformationMessage(`${MESSAGE_PREFIX} removed the old Airlock wrapper from the Claude Code and Codex settings.${kept} Reload the window so that they start without it.`, RELOAD_ACTION);
        if (choice === RELOAD_ACTION) {
            await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
        }
    }

    /** 설정 정리 계획을 적용하고, 실패한 설정 이름을 반환한다. */
    private async applySettingsCleanup(plan: SettingsCleanup): Promise<string[]> {
        const log = logger();
        const steps: [boolean, string, () => Promise<void>][] = [
            [plan.clearClaudeWrapper, 'claudeCode.claudeProcessWrapper', () => adapter.clearClaudeWrapper()],
            [plan.claudeEnvironment !== undefined, 'claudeCode.environmentVariables', () => adapter.writeClaudeEnvironment(plan.claudeEnvironment ?? [])],
            [plan.clearCodexExecutable, 'chatgpt.cliExecutable', () => adapter.clearCodexExecutable()],
        ];
        const failed: string[] = [];
        for (const [needed, name, apply] of steps) {
            if (!needed) {
                continue;
            }
            try {
                await apply();
                log.info(`removed the old wrapper from ${name}`);
            } catch (err) {
                failed.push(name);
                log.warn(`could not update ${name}: ${err}`);
            }
        }
        if (plan.previousCliPaths.length > 0) {
            log.info(`not restored (local paths break remote windows): ${plan.previousCliPaths.join(', ')}`);
        }
        return failed;
    }

    /** 옛 저장소의 세션 메타데이터를 읽어 이 확장 저장소의 목록에 합친다. 대화 기록 이전에서 원격 위치를 알아내는 데 쓴다. */
    private async saveLegacySessions(): Promise<void> {
        const log = logger();
        const globalStorage = this.context.globalStorageUri.fsPath;
        const ids = adapter.installedLegacyExtensions().map((extension) => extension.id);
        const roots = legacyStorageRoots(path.dirname(globalStorage), adapter.legacyStorageRootOverride(), ids, this.windows);
        const found = (await Promise.all(roots.map((root) => adapter.readLegacySessions(legacyShadowsDir(root, this.windows))))).flat();
        if (found.length === 0) {
            return;
        }
        const file = path.join(globalStorage, SAVED_SESSIONS_FILE);
        const saved = await adapter.readSavedSessions(file);
        const merged = mergeLegacySessions(saved, found);
        if (JSON.stringify(merged) === JSON.stringify(saved)) {
            return;
        }
        try {
            await adapter.writeSavedSessions(file, merged);
            log.info(`saved ${merged.length} old Airlock session(s) for migration`);
        } catch (err) {
            log.warn(`could not save the old Airlock sessions: ${err}`);
        }
    }
}
