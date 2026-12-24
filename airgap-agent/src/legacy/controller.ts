/**
 * Boundary for old Airlock detection. Checks every time this extension is activated and whenever the extension list or settings change, and holds the result as state.
 * The UI (setup page, status bar) draws from this state.
 *
 * 1) Old extension present: if an old extension is enabled in this profile, this extension's features are stopped (enforced). The user removes it from the setup page.
 *    This is because the old extension resets the official extension settings to the old wrapper and switches remote windows to the old approach every time a window opens.
 * 2) Leftover settings: if official extension settings point to an old wrapper, they are cleared without asking. They are values made by old Airlock, and if they remain,
 *    the official extension running on the remote host fails to start. In a window where the old extension is running it would revert them, so this is done after the window is reopened.
 * Session metadata of the old storage is copied into this extension's storage on every check. VS Code deletes the old storage when the old extension is removed.
 */

import * as path from 'node:path';

import type { LegacyRemoteData } from 'airgap-agent-common/legacy';
import { logger } from 'airgap-agent-common/logger';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { uninstallExtension } from '../core/extensions';
import { readTextFile } from '../core/files';
import { userSettingsFiles, writeSettingsFile } from '../core/settings/adapter';
import { editSettings, parseSettings, userDirFromGlobalStorage } from '../core/settings/service';
import * as adapter from './adapter';
import type { LegacyExtension, LegacySession, LegacyStatus, RemoteLegacyStatus, SettingsStatus } from './model';
import { AGENT_SETTINGS, agentSettingsFrom, isLegacyWrapper, LEGACY_CODEX_WRAPPER_STEM, legacyCodexConfigPath, legacyShadowsDir, legacyStorageRoots, mergeLegacySessions, needsSettingsCleanup, planSettingsCleanup, settingsCleanupEdits, settingsCleanupNames } from './service';

/** Old session list file copied into this extension's storage. */
const SAVED_SESSIONS_FILE = 'legacy-sessions.json';
/** globalState key used to show the cleaned-up settings even after the window is reopened. */
const SETTINGS_REPORT_KEY = 'airgapAgent.legacySettingsReport';
const WINDOWS_PLATFORM = 'win32';

/** Stored settings cleanup report. */
interface SettingsReport {
    cleaned: string[];
    previousCliPaths: string[];
}

export class LegacyGuard implements vscode.Disposable {
    private readonly disposables: vscode.Disposable[] = [];
    private readonly changed = new vscode.EventEmitter<void>();
    private readonly windows = process.platform === WINDOWS_PLATFORM;
    /** IDs (lowercase) of old extensions removed in this window. A removed extension can stay in the list until the window is reopened. */
    private readonly removed = new Set<string>();
    private removeFailed: string[] = [];
    private blocked = false;
    private failedSettings: string[] = [];
    private cleanedInThisWindow = false;
    private cameBack = false;
    /** Settings cleaned up in this window, as `cleanedKey` values. If such a setting has an old value again, an old extension in another window or profile reverted it. */
    private readonly cleanedNames = new Set<string>();
    /** Settings files this window failed to write, with the content it read. The same content is not written again. */
    private readonly failedWrites = new Map<string, string>();
    /** Settings cleanup in progress. A change made by the cleanup fires the change event again, so runs are queued to avoid overlapping. */
    private cleaning: Promise<void> = Promise.resolve();
    /** Old leftovers on this window's remote host. Filled in after checking in a remote window. */
    private remote: RemoteLegacyStatus | undefined;
    /** IDs (lowercase) of old remote extensions removed in this window. They stay in the remote extension list until the window is reopened. */
    private readonly removedRemote = new Set<string>();

    /** Notifies when the state changes. */
    readonly onDidChange = this.changed.event;

    constructor(private readonly context: vscode.ExtensionContext) {}

    /** Starts the check. Returns true if there is no old extension, or false if there is one so that features are stopped. */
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

    /** Current state. */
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

    /** Removes the old extension. Copies the session metadata once more just before removal. The result is reported through the state. */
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
     * Checks the old Airlock leftovers on this window's remote host. Call it in a remote window after the remote extension responds.
     * extensions is the list of old remote extensions (airlock-remote) reported by the remote extension.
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
     * Cleans up the old Airlock leftovers on the remote host. Cleans the old Codex directory first, and removes the old remote extension only if that went well.
     * If another window or machine is using old Airlock, the remote extension does not delete the directory, so the old remote extension is left as well.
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

    /** Old session list copied into this extension's storage. */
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
            // An old extension was installed while this window was running. Features that already started stop when the window is reopened.
            this.blocked = true;
            logger().warn('old extension installed while this window was running');
        }
        this.changed.fire();
    }

    private onConfigurationChanged(event: vscode.ConfigurationChangeEvent): void {
        if (this.blocked || !AGENT_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
            return;
        }
        void this.cleanSettings();
    }

    /** Clears official extension settings that point to an old wrapper. Runs after the previous cleanup finishes. */
    private cleanSettings(): Promise<void> {
        this.cleaning = this.cleaning.then(() => this.cleanSettingsOnce()).catch((err) => logger().warn(`could not clean the old wrapper settings: ${err}`));
        return this.cleaning;
    }

    /**
     * Reads the local user settings files (default profile and other profiles) once and cleans them up. Does nothing if there is nothing to clear.
     * The files are edited directly: in a remote window, the configuration API writes the machine-scoped Claude Code settings to the remote machine settings,
     * so the local value stays and the official extension keeps failing after every reload (confirmed 2026-12-24).
     */
    private async cleanSettingsOnce(): Promise<void> {
        const log = logger();
        const userDir = userDirFromGlobalStorage(this.context.globalStorageUri.fsPath);
        if (!userDir) {
            log.warn(`could not find the user settings folder from ${this.context.globalStorageUri.fsPath}`);
            return;
        }
        const cleaned: string[] = [];
        const failed: string[] = [];
        const previousCliPaths: string[] = [];
        let attempted = false;
        for (const file of await userSettingsFiles(userDir)) {
            const text = await readTextFile(file);
            const settings = text === undefined ? undefined : parseSettings(text);
            if (text === undefined || !settings) {
                continue;
            }
            const agent = agentSettingsFrom(settings);
            const codexCliPath = agent.codexExecutable !== undefined && isLegacyWrapper(agent.codexExecutable, LEGACY_CODEX_WRAPPER_STEM, this.windows) ? await adapter.readLegacyCodexCliPath(legacyCodexConfigPath(agent.codexExecutable, this.windows)) : undefined;
            const plan = planSettingsCleanup(agent, codexCliPath, this.windows);
            if (!needsSettingsCleanup(plan)) {
                continue;
            }
            const names = settingsCleanupNames(plan);
            if (!this.cameBack && names.some((name) => this.cleanedNames.has(cleanedKey(file, name)))) {
                // A setting cleared in this window has an old value again. This profile has no old extension, so an old extension in another window or profile reverted it.
                this.cameBack = true;
                log.warn('the old wrapper settings came back after they were removed');
            }
            if (this.failedWrites.get(file) === text) {
                // Already failed with the same content. Trying again gives the same result.
                failed.push(...names);
                continue;
            }
            attempted = true;
            previousCliPaths.push(...plan.previousCliPaths);
            try {
                await writeSettingsFile(file, editSettings(text, settingsCleanupEdits(settings, plan)));
                cleaned.push(...names);
                for (const name of names) {
                    this.cleanedNames.add(cleanedKey(file, name));
                }
                this.failedWrites.delete(file);
                log.info(`removed the old wrapper from ${names.join(', ')} in ${file}`);
            } catch (err) {
                failed.push(...names);
                this.failedWrites.set(file, text);
                log.warn(`could not update ${file}: ${err}`);
            }
        }
        const failedNames = [...new Set(failed)];
        const failedChanged = JSON.stringify(failedNames) !== JSON.stringify(this.failedSettings);
        this.failedSettings = failedNames;
        if (!attempted) {
            if (failedChanged) {
                this.changed.fire();
            }
            return;
        }
        this.cleanedInThisWindow = this.cleanedInThisWindow || cleaned.length > 0;
        const previous = this.context.globalState.get<SettingsReport>(SETTINGS_REPORT_KEY);
        const knownPaths = previous?.previousCliPaths ?? [];
        const newPaths = [...new Set(previousCliPaths)].filter((cliPath) => !knownPaths.includes(cliPath));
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

    /** Reads the session metadata of the old storage and merges it into the list in this extension's storage. Used to find the remote location in conversation history migration. */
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

/** Key of a setting cleaned up in this window: the settings file and the setting name. */
function cleanedKey(file: string, name: string): string {
    return `${file}\n${name}`;
}
