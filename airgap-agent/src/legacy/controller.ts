/**
 * 옛 Airlock 확인 경계. 이 확장이 켜질 때마다, 그리고 확장 목록·설정이 바뀔 때마다 확인하고 결과를 상태로 들고 있는다.
 * 화면(마법사, 상태 표시줄)은 이 상태를 보고 그린다.
 *
 * 1) 옛 확장 유무: 이 프로필에 옛 확장이 켜져 있으면 이 확장의 기능을 멈춘다(강제). 제거는 사용자가 마법사에서 한다.
 *    옛 확장은 창이 열릴 때마다 공식 확장 설정을 옛 wrapper 로 되돌리고 원격 창을 옛 방식으로 바꾸기 때문이다.
 * 2) 남은 설정: 공식 확장 설정이 옛 wrapper 를 가리키면 묻지 않고 지운다. 옛 Airlock 이 만든 값이며, 남아 있으면
 *    원격에서 실행되는 공식 확장이 시작에 실패한다. 옛 확장이 실행 중인 창에서는 지워도 되돌리므로 창을 다시 연 뒤에 한다.
 * 옛 저장소의 세션 메타데이터는 확인할 때마다 이 확장 저장소에 복사해 둔다. 옛 확장을 제거하면 VS Code 가 옛 저장소를 지운다.
 */

import * as path from 'node:path';

import type { LegacyRemoteData } from 'airgap-agent-common/legacy';
import { logger } from 'airgap-agent-common/logger';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { uninstallExtension } from '../core/extensions';
import * as adapter from './adapter';
import type { AgentSettings, LegacyExtension, LegacySession, LegacyStatus, RemoteLegacyStatus, SettingsCleanup, SettingsStatus } from './model';
import { isLegacyWrapper, LEGACY_CODEX_WRAPPER_STEM, legacyCodexConfigPath, legacyShadowsDir, legacyStorageRoots, mergeLegacySessions, needsSettingsCleanup, planSettingsCleanup } from './service';

/** 이 확장 저장소에 복사해 두는 옛 세션 목록 파일. */
const SAVED_SESSIONS_FILE = 'legacy-sessions.json';
/** 정리한 설정 내용을 창을 다시 연 뒤에도 보여 주기 위한 globalState 키. */
const SETTINGS_REPORT_KEY = 'airgapAgent.legacySettingsReport';
const WINDOWS_PLATFORM = 'win32';

/** 저장해 두는 설정 정리 내용. */
interface SettingsReport {
    cleaned: string[];
    previousCliPaths: string[];
}

export class LegacyGuard implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly changed = new vscode.EventEmitter<void>();
    private readonly windows = process.platform === WINDOWS_PLATFORM;
    /** 이 창에서 제거한 옛 확장 ID(소문자). 제거한 확장은 창을 다시 열 때까지 목록에 남을 수 있다. */
    private readonly removed = new Set<string>();
    private removeFailed: string[] = [];
    private blocked = false;
    private failedSettings: string[] = [];
    private cleanedInThisWindow = false;
    private cameBack = false;
    /** 이 창에서 정리한 설정 이름. 이 설정이 다시 옛 값을 가지면 다른 창이나 프로필의 옛 확장이 되돌린 것이다. */
    private readonly cleanedNames = new Set<string>();
    /** 이 창에서 쓰지 못한 설정과 그때 쓰려던 값. 같은 값이면 다시 쓰지 않는다. */
    private readonly failedWrites = new Map<string, string>();
    /** 진행 중인 설정 정리. 정리가 바꾼 설정이 다시 변경 이벤트를 부르므로 겹치지 않게 차례로 돌린다. */
    private cleaning: Promise<void> = Promise.resolve();
    /** 이 창의 원격 호스트에 남은 옛 흔적. 원격 창에서 확인한 뒤에 채워진다. */
    private remote: RemoteLegacyStatus | undefined;
    /** 이 창에서 제거한 옛 원격 확장 ID(소문자). 창을 다시 열 때까지 원격 확장 목록에 남는다. */
    private readonly removedRemote = new Set<string>();

    /** 상태가 바뀌면 알린다. */
    readonly onDidChange = this.changed.event;

    constructor(private readonly context: vscode.ExtensionContext) {}

    /** 확인을 시작한다. 옛 확장이 없으면 true 를 반환하고, 있으면 기능을 멈추도록 false 를 반환한다. */
    async start(): Promise<boolean> {
        await this.saveLegacySessions();
        this.disposables.push(
            this.changed,
            vscode.extensions.onDidChange(() => this.onExtensionsChanged()),
            vscode.workspace.onDidChangeConfiguration((event) => this.onConfigurationChanged(event)),
        );
        const legacy = this.installed();
        if (legacy.length > 0) {
            this.blocked = true;
            logger().warn(`old extension installed (${describe(legacy)}); features are paused until it is removed`);
            return false;
        }
        await this.cleanSettings();
        return true;
    }

    /** 현재 상태. */
    status(): LegacyStatus {
        const report = this.context.globalState.get<SettingsReport>(SETTINGS_REPORT_KEY);
        const settings: SettingsStatus = {
            cleaned: report?.cleaned ?? [],
            failed: [...this.failedSettings],
            previousCliPaths: report?.previousCliPaths ?? [],
            cameBack: this.cameBack,
            cleanedInThisWindow: this.cleanedInThisWindow,
        };
        return { installed: this.installed(), removedInThisWindow: this.removed.size > 0, removeFailed: [...this.removeFailed], blocked: this.blocked, settings, remote: this.remote };
    }

    /** 옛 확장을 제거한다. 제거하기 직전에 세션 메타데이터를 한 번 더 복사한다. 결과는 상태로 알린다. */
    async removeLegacyExtensions(): Promise<void> {
        const log = logger();
        const legacy = this.installed();
        if (legacy.length === 0) {
            return;
        }
        await this.saveLegacySessions();
        this.removeFailed = [];
        for (const extension of legacy) {
            try {
                await uninstallExtension(extension.id);
                this.removed.add(extension.id.toLowerCase());
                log.info(`uninstalled old extension ${extension.id} ${extension.version}`);
            } catch (err) {
                this.removeFailed.push(extension.id);
                log.warn(`could not uninstall ${extension.id}: ${err}`);
            }
        }
        this.changed.fire();
    }

    /**
     * 이 창의 원격 호스트에 남은 옛 Airlock 흔적을 확인한다. 원격 창에서 원격 확장이 응답한 뒤에 부른다.
     * extensions 는 원격 확장이 알려 준 옛 원격 확장(airlock-remote) 목록이다.
     */
    async inspectRemote(host: string, extensions: RemoteExtensionInfo[]): Promise<void> {
        const data = await this.remoteData();
        const remaining = this.remainingRemote(extensions);
        if (remaining.length > 0 || data?.exists) {
            logger().info(`old Airlock left on ${host}: extensions=[${remaining.map((extension) => `${extension.id} ${extension.version}`).join(', ')}] data=${data?.exists ? `${data.path} ${data.bytes} bytes, servers in use ${data.inUse}, orphaned ${data.orphaned}` : '<none>'}`);
        }
        this.remote = { host, extensions: remaining, data, cleaning: false, cleaned: this.remote?.cleaned ?? false, error: this.remote?.error };
        this.changed.fire();
    }

    /**
     * 원격 호스트의 옛 Airlock 흔적을 지운다. 옛 Codex 디렉터리를 먼저 정리하고, 그 결과가 좋을 때만 옛 원격 확장을 제거한다.
     * 다른 창이나 PC 가 옛 Airlock 을 쓰는 중이면 원격 확장이 디렉터리를 지우지 않으므로 옛 원격 확장도 그대로 둔다.
     */
    async cleanRemote(): Promise<void> {
        const remote = this.remote;
        if (!remote || remote.cleaning) {
            return;
        }
        const log = logger();
        this.remote = { ...remote, cleaning: true, error: undefined };
        this.changed.fire();
        let error: string | undefined;
        try {
            const cleanup = await adapter.cleanLegacyRemoteData();
            if (!cleanup) {
                error = 'The remote extension gave an unexpected answer. Reload the window and try again.';
            } else if (!cleanup.removed) {
                error = cleanup.reason ?? 'The old Airlock data could not be deleted.';
            } else {
                log.info(`deleted the old Airlock data on ${remote.host} (stopped ${cleanup.stopped} old Codex server(s))`);
            }
        } catch (err) {
            log.warn(`could not clean up the old Airlock data on ${remote.host}: ${err}`);
            error = `Could not clean up the old Airlock data: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (error === undefined) {
            const failed: string[] = [];
            for (const extension of this.remainingRemote(remote.extensions)) {
                try {
                    await uninstallExtension(extension.id);
                    this.removedRemote.add(extension.id.toLowerCase());
                    log.info(`uninstalled old remote extension ${extension.id} ${extension.version} from ${remote.host}`);
                } catch (err) {
                    failed.push(extension.id);
                    log.warn(`could not uninstall ${extension.id} from ${remote.host}: ${err}`);
                }
            }
            if (failed.length > 0) {
                error = `Could not uninstall ${failed.join(', ')}. Uninstall it from the Extensions view.`;
            }
        }
        const data = (await this.remoteData()) ?? remote.data;
        this.remote = { host: remote.host, extensions: this.remainingRemote(remote.extensions), data, cleaning: false, cleaned: error === undefined, error };
        this.changed.fire();
    }

    /** 이 확장 저장소에 복사해 둔 옛 세션 목록. */
    async savedSessions(): Promise<LegacySession[]> {
        return adapter.readSavedSessions(this.savedSessionsFile());
    }

    dispose(): void {
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
    }

    private remainingRemote(extensions: RemoteExtensionInfo[]): RemoteExtensionInfo[] {
        return extensions.filter((extension) => !this.removedRemote.has(extension.id.toLowerCase()));
    }

    private async remoteData(): Promise<LegacyRemoteData | undefined> {
        try {
            return await adapter.legacyRemoteData();
        } catch (err) {
            logger().warn(`could not check the old Airlock data on the remote host: ${err}`);
            return undefined;
        }
    }

    private installed(): LegacyExtension[] {
        return adapter.installedLegacyExtensions().filter((extension) => !this.removed.has(extension.id.toLowerCase()));
    }

    private onExtensionsChanged(): void {
        if (this.installed().length > 0 && !this.blocked) {
            // 이 창이 실행되는 동안 옛 확장이 설치되었다. 이미 시작한 기능은 창을 다시 열면 멈춘다.
            this.blocked = true;
            logger().warn('old extension installed while this window was running');
        }
        this.changed.fire();
    }

    private onConfigurationChanged(event: vscode.ConfigurationChangeEvent): void {
        if (this.blocked || !adapter.WATCHED_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
            return;
        }
        void this.cleanSettings();
    }

    /** 옛 wrapper 를 가리키는 공식 확장 설정을 지운다. 앞선 정리가 끝난 뒤에 돈다. */
    private cleanSettings(): Promise<void> {
        this.cleaning = this.cleaning.then(() => this.cleanSettingsOnce()).catch((err) => logger().warn(`could not clean the old wrapper settings: ${err}`));
        return this.cleaning;
    }

    /** 설정을 한 번 읽어 정리한다. 지울 것이 없으면 아무것도 하지 않는다. */
    private async cleanSettingsOnce(): Promise<void> {
        const log = logger();
        const settings = adapter.readAgentSettings();
        const codexCliPath = settings.codexExecutable !== undefined && isLegacyWrapper(settings.codexExecutable, LEGACY_CODEX_WRAPPER_STEM, this.windows) ? await adapter.readLegacyCodexCliPath(legacyCodexConfigPath(settings.codexExecutable, this.windows)) : undefined;
        const plan = planSettingsCleanup(settings, codexCliPath, this.windows);
        if (!needsSettingsCleanup(plan)) {
            return;
        }
        const steps = settingSteps(settings, plan);
        if (!this.cameBack && steps.some((step) => this.cleanedNames.has(step.name))) {
            // 이 창에서 지운 설정이 다시 옛 값을 가진다. 이 프로필에는 옛 확장이 없으므로 다른 창이나 프로필의 옛 확장이 되돌린 것이다.
            this.cameBack = true;
            log.warn('the old wrapper settings came back after they were removed');
        }
        const cleaned: string[] = [];
        const failed: string[] = [];
        let attempted = false;
        for (const step of steps) {
            if (this.failedWrites.get(step.name) === step.value) {
                // 같은 값으로 이미 실패했다. 다시 해도 같은 결과다.
                failed.push(step.name);
                continue;
            }
            attempted = true;
            try {
                await step.apply();
                cleaned.push(step.name);
                this.cleanedNames.add(step.name);
                this.failedWrites.delete(step.name);
                log.info(`removed the old wrapper from ${step.name}`);
            } catch (err) {
                failed.push(step.name);
                this.failedWrites.set(step.name, step.value);
                log.warn(`could not update ${step.name}: ${err}`);
            }
        }
        this.failedSettings = failed;
        if (!attempted) {
            return;
        }
        this.cleanedInThisWindow = this.cleanedInThisWindow || cleaned.length > 0;
        const previous = this.context.globalState.get<SettingsReport>(SETTINGS_REPORT_KEY);
        const knownPaths = previous?.previousCliPaths ?? [];
        const newPaths = plan.previousCliPaths.filter((cliPath) => !knownPaths.includes(cliPath));
        if (newPaths.length > 0) {
            log.info(`not restored (local paths break remote windows): ${newPaths.join(', ')}`);
        }
        const report: SettingsReport = {
            cleaned: [...new Set([...(previous?.cleaned ?? []), ...cleaned])],
            previousCliPaths: [...knownPaths, ...newPaths],
        };
        await this.context.globalState.update(SETTINGS_REPORT_KEY, report);
        this.changed.fire();
    }

    private savedSessionsFile(): string {
        return path.join(this.context.globalStorageUri.fsPath, SAVED_SESSIONS_FILE);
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
        const file = this.savedSessionsFile();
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

function describe(extensions: LegacyExtension[]): string {
    return extensions.map((extension) => `${extension.id} ${extension.version}`).join(', ');
}

/** 설정 정리 한 단계: 설정 이름, 지금 값(같은 값에서 실패했는지 비교하는 데 쓴다), 적용 함수. */
interface SettingStep {
    name: string;
    value: string;
    apply: () => Promise<void>;
}

/** 정리 계획에서 실제로 쓸 단계만 고른다. */
function settingSteps(settings: AgentSettings, plan: SettingsCleanup): SettingStep[] {
    const steps: SettingStep[] = [];
    if (plan.clearClaudeWrapper) {
        steps.push({ name: 'claudeCode.claudeProcessWrapper', value: JSON.stringify(settings.claudeWrapper), apply: () => adapter.clearClaudeWrapper() });
    }
    if (plan.claudeEnvironment !== undefined) {
        const environment = plan.claudeEnvironment;
        steps.push({ name: 'claudeCode.environmentVariables', value: JSON.stringify(settings.claudeEnvironment), apply: () => adapter.writeClaudeEnvironment(environment) });
    }
    if (plan.clearCodexExecutable) {
        steps.push({ name: 'chatgpt.cliExecutable', value: JSON.stringify(settings.codexExecutable), apply: () => adapter.clearCodexExecutable() });
    }
    return steps;
}
