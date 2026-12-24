/**
 * Boundary for the remote installation of the official agent extensions (Claude Code, Codex).
 *
 * Knows what is installed on the remote host from the list the remote extension reports, and installs when the user clicks on the setup page.
 * Installing needs user confirmation, so it is not done without asking. Updates are left to the VS Code auto update.
 * An extension missing on the remote host is a pending task on the setup page. If the user chooses not to use it ([Don't Use]), it is not treated as a pending task on any host.
 * The remote state is received first after the remote extension is ready, and asked again when the window gains focus, when the setup page opens, and after an install.
 * Installs or removals the user does directly in the Extensions view are reflected at those times.
 */

import { logger } from 'airgap-agent-common/logger';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { currentInventory } from '../setup/controller';
import * as adapter from './adapter';
import type { InstallRun, OfficialAgent, OfficialStatus } from './model';
import { installedVersion, officialExtension, officialItems, withNotUsed } from './service';

/** Number of retries and the interval for checking until the remote extension host enables the new extension after an install. */
const APPEAR_ATTEMPTS = 10;
const APPEAR_RETRY_MS = 1000;
const THE_REMOTE_HOST = 'the remote host';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OfficialExtensions implements vscode.Disposable {
    private readonly log = logger();
    private readonly changed = new vscode.EventEmitter<void>();
    /** Notifies when the state changes. The setup page redraws. */
    readonly onDidChange = this.changed.event;
    private readonly runs = new Map<OfficialAgent, InstallRun>();
    private installed: RemoteExtensionInfo[] = [];
    private known = false;
    private host: string | undefined;
    /** Reason the first check failed. Cleared once the state is received. */
    private checkError: string | undefined;

    constructor(private readonly context: vscode.ExtensionContext) {
        adapter.syncOfficialState(context);
    }

    status(): OfficialStatus {
        return { known: this.known, host: this.host, error: this.known ? undefined : this.checkError, items: officialItems(this.installed, this.runs, adapter.notUsedExtensions(this.context)) };
    }

    /** Records that the user does not use that extension. It is not treated as a pending task on any host. Pressing [Install] removes it from the record. */
    async decline(agent: OfficialAgent): Promise<void> {
        const extension = officialExtension(agent);
        if (extension) {
            await this.setNotUsed(extension.id, true);
            this.log.info(`${extension.id} is marked as not used; the setup no longer asks to install it`);
        }
        this.changed.fire();
    }

    /** Sets the state from the list received after the remote extension is ready. host is undefined if the window has no remote folder. */
    update(host: string | undefined, installed: RemoteExtensionInfo[]): void {
        this.host = host;
        this.known = true;
        this.checkError = undefined;
        this.log.info(`official extensions on ${host ?? THE_REMOTE_HOST}: ${installed.length > 0 ? installed.map((info) => `${info.id} ${info.version}`).join(', ') : '<none>'}`);
        this.installed = installed;
        this.changed.fire();
    }

    /** Records that the remote state could not be received. The setup page shows the reason, and the next refresh asks again. */
    unavailable(host: string | undefined, reason: string): void {
        this.host = host;
        this.checkError = reason;
        this.log.warn(`could not check the official extensions on ${host ?? THE_REMOTE_HOST}: ${reason}`);
        this.changed.fire();
    }

    /**
     * Asks for the remote state again. Does nothing while the first check is still running.
     * After a failed first check, a response sets the state, so a remote extension that became ready later is picked up.
     */
    async refresh(): Promise<void> {
        if (!this.known && this.checkError === undefined) {
            return;
        }
        try {
            const inventory = await currentInventory(this.context);
            if (!inventory) {
                return;
            }
            if (this.known) {
                this.set(inventory.official);
            } else {
                this.update(this.host, inventory.official);
            }
        } catch (err) {
            this.log.warn(`could not check the official extensions on ${this.host ?? THE_REMOTE_HOST}: ${err}`);
        }
    }

    /** Installs an official extension on the remote host. Called when the user clicks on the setup page. Does nothing if it already exists or is being installed. */
    async install(agent: OfficialAgent): Promise<void> {
        const extension = officialExtension(agent);
        if (!extension || !this.known || this.runs.get(agent)?.installing || installedVersion(this.installed, extension.id) !== undefined) {
            this.changed.fire();
            return;
        }
        const host = this.host ?? THE_REMOTE_HOST;
        await this.setNotUsed(extension.id, false);
        this.runs.set(agent, { installing: true, error: undefined });
        this.changed.fire();
        this.log.info(`installing ${extension.id} on ${host}`);
        let error: string | undefined;
        try {
            await adapter.installFromMarketplace(extension.id);
            if (!(await this.waitUntilInstalled(extension.id))) {
                error = `VS Code finished, but ${extension.name} is not running on ${host}. Open the Extensions view and use "Install in SSH: ${host}" on ${extension.name}, or check whether it is disabled there.`;
            }
        } catch (err) {
            if (adapter.isCanceled(err)) {
                this.log.info(`installing ${extension.id} was canceled`);
            } else {
                error = `Could not install ${extension.name} on ${host}: ${err instanceof Error ? err.message : String(err)}`;
            }
            await this.refresh();
        }
        if (error) {
            this.log.warn(error);
        } else if (installedVersion(this.installed, extension.id) !== undefined) {
            this.log.info(`${extension.id} ${installedVersion(this.installed, extension.id)} is installed on ${host}`);
        }
        this.runs.set(agent, { installing: false, error });
        this.changed.fire();
    }

    dispose(): void {
        this.changed.dispose();
    }

    /** After an install, waits briefly until that extension shows up in the remote extension host. true if it shows up. */
    private async waitUntilInstalled(id: string): Promise<boolean> {
        for (let attempt = 1; attempt <= APPEAR_ATTEMPTS; attempt++) {
            await this.refresh();
            if (installedVersion(this.installed, id) !== undefined) {
                return true;
            }
            if (attempt < APPEAR_ATTEMPTS) {
                await delay(APPEAR_RETRY_MS);
            }
        }
        return false;
    }

    private async setNotUsed(id: string, notUsed: boolean): Promise<void> {
        const list = adapter.notUsedExtensions(this.context);
        const next = withNotUsed(list, id, notUsed);
        if (next !== list) {
            await adapter.saveNotUsedExtensions(this.context, next);
        }
    }

    private set(installed: RemoteExtensionInfo[]): void {
        const before = JSON.stringify(this.installed);
        this.installed = installed;
        if (JSON.stringify(installed) !== before) {
            this.changed.fire();
        }
    }
}
