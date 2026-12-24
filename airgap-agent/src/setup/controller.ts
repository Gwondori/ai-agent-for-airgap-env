/**
 * Boundary for installing the remote extension. In a remote window, installs it if the remote extension is missing or older than the one in the extension package.
 * If a remote extension with a different ID exists on the same remote host, it is removed first. The remote extension is part of this product, so it is installed without asking.
 */

import * as path from 'node:path';

import { logger } from 'airgap-agent-common/logger';
import { REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { uninstallExtension } from '../core/extensions';
import * as adapter from './adapter';
import type { BundledRemote } from './model';
import { needsRemoteInstall } from './service';

const RESOURCES_DIR = 'resources';
/** Remote extension VSIX in the extension package and its info file. Must match the names in scripts/bundle.mjs. */
const BUNDLED_REMOTE_VSIX = 'remote.vsix';
const BUNDLED_REMOTE_INFO = 'remote.json';
/** Number of retries and the interval, for when the remote extension host has just started and the command is not registered yet. */
const PING_ATTEMPTS = 3;
const PING_RETRY_MS = 2000;
/** Number of retries and the interval for checking until a newly installed remote extension answers to its own ID. */
const INVENTORY_ATTEMPTS = 10;
const INVENTORY_RETRY_MS = 1000;
/** Maximum time to wait for the remote extension before using remote features. Waits for the remote extension install (including file transfer) to finish. */
const REMOTE_READY_TIMEOUT_MS = 150_000;
const RELOAD_ACTION = 'Reload Window';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const MESSAGE_PREFIX = 'AI Agent for Airgap Env:';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Remote extension state. inventory is the result of asking by extension ID; if absent, only the shared ping result exists. */
interface RemoteStatus {
    inventory?: RemoteInventory;
    ping?: RemotePing;
}

/** Checks the remote extension state once. Asks by extension ID first, and uses the shared ping if there is no response. */
async function probeRemote(extensionId: string): Promise<RemoteStatus> {
    const inventory = await adapter.inspectRemote(extensionId);
    if (inventory) {
        return { inventory, ping: inventory };
    }
    const ping = await adapter.pingRemote();
    return ping ? { ping } : {};
}

/** Checks the remote extension state. Retries a few times in case the remote extension host starts late. */
async function remoteStatus(extensionId: string): Promise<RemoteStatus> {
    for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt++) {
        const status = await probeRemote(extensionId);
        if (status.ping) {
            return status;
        }
        if (attempt < PING_ATTEMPTS) {
            await delay(PING_RETRY_MS);
        }
    }
    return {};
}

/**
 * Removes remote extensions with a different ID on the same remote host. true if removal was attempted.
 * Duplicate extensions register the same shared command, so whichever registered first intercepts it and makes the remote extension look like an old version (observed with the pre-switch design).
 * The remaining extension must reload the window to register the shared command, so the user is told to reload.
 */
async function removeDuplicateRemotes(inventory: RemoteInventory): Promise<boolean> {
    const log = logger();
    if (inventory.duplicates.length === 0) {
        return false;
    }
    const removed: string[] = [];
    for (const duplicate of inventory.duplicates) {
        try {
            await uninstallExtension(duplicate.id);
            removed.push(duplicate.id);
            log.info(`removed duplicate ${duplicate.id} ${duplicate.version} from the remote host (keeping ${inventory.id} ${inventory.version})`);
        } catch (err) {
            log.warn(`could not remove duplicate ${duplicate.id}: ${err}`);
        }
    }
    if (removed.length === 0) {
        void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} other copies of the remote extension (${inventory.duplicates.map((duplicate) => duplicate.id).join(', ')}) are installed on the remote host and could not be removed. Uninstall them from the Extensions view and reload the window.`);
        return true;
    }
    const choice = await vscode.window.showInformationMessage(`${MESSAGE_PREFIX} removed a duplicate remote extension (${removed.join(', ')}). Reload the window to finish.`, RELOAD_ACTION);
    if (choice === RELOAD_ACTION) {
        await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
    }
    return true;
}

/** Remote extension info in the extension package. undefined if absent. */
async function bundledRemote(context: vscode.ExtensionContext): Promise<BundledRemote | undefined> {
    return adapter.readBundledRemote(context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_INFO)));
}

/** Brings the remote extension in line in a remote window. Cleans up duplicate installs first, then installs from the VSIX in the extension package if it is missing or outdated. */
export async function ensureRemoteExtension(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const vsix = context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_VSIX));
    const bundled = await bundledRemote(context);
    if (!bundled || !(await adapter.exists(vsix))) {
        log.warn('remote setup skipped: the remote extension is not bundled');
        return;
    }
    const status = await remoteStatus(bundled.id);
    if (status.inventory && status.inventory.legacy.length > 0) {
        // An old remote extension uses different command names, so it does not conflict. Another machine using the same remote account may still use the old design, so it is not removed without asking.
        // Cleanup is done on the setup page after confirmation.
        log.info(`old remote extension still installed: ${status.inventory.legacy.map((item) => `${item.id} ${item.version}`).join(', ')}`);
    }
    if (status.inventory && (await removeDuplicateRemotes(status.inventory))) {
        return;
    }
    // Only an answer to this extension's own ID counts. The shared ping can be answered by a remote extension with another ID (for example a build
    // from before the publisher changed). That one is a duplicate: this extension's remote part is installed, and the duplicate is removed once it reports it.
    const installed = status.inventory;
    if (!needsRemoteInstall(installed, bundled.version)) {
        log.info(`remote extension ${installed?.version} is up to date`);
        return;
    }
    const other = !installed && status.ping ? `; another remote extension answers: ${status.ping.version} protocol ${status.ping.protocolVersion}` : '';
    log.info(`installing remote extension ${bundled.version} (installed: ${installed ? `${installed.version} protocol ${installed.protocolVersion}` : '<none>'}${other})`);
    // VS Code's install command shows the install-complete notification, and the notification shown when replacing a running older version requires a reload.
    // VS Code processes extension installs in turn, so if another extension's auto-update is stuck, the install waits behind it (observed on an air-gapped remote host).
    // The install is not failing but finishing late, so the user is told to wait.
    try {
        await adapter.installVsix(vsix);
    } catch (err) {
        log.warn(`remote extension install is still pending: ${err}`);
        void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} installing the remote extension is taking long. VS Code installs extensions one at a time and may be waiting for other extension updates. It usually finishes on its own; if it does not, reload the window.`);
        return;
    }
    const after = await waitForInventory(bundled.id);
    if (after && (await removeDuplicateRemotes(after))) {
        return;
    }
    log.info(needsRemoteInstall(after, bundled.version) ? `remote extension ${bundled.version} installed; reload the window to activate it (running: ${after?.version ?? '<none>'})` : `remote extension ${after?.version} is active`);
}

/**
 * After an install, waits briefly until the remote extension answers to its own ID. undefined if it does not.
 * A newly added extension starts in the running remote extension host. One that replaced a running older version answers with the older version until the window is reloaded.
 */
async function waitForInventory(extensionId: string): Promise<RemoteInventory | undefined> {
    for (let attempt = 1; attempt <= INVENTORY_ATTEMPTS; attempt++) {
        const inventory = await adapter.inspectRemote(extensionId);
        if (inventory) {
            return inventory;
        }
        if (attempt < INVENTORY_ATTEMPTS) {
            await delay(INVENTORY_RETRY_MS);
        }
    }
    return undefined;
}

/**
 * Asks once without waiting for the remote extension state. undefined if it does not respond with the same protocol version as this extension.
 * Used to re-check things that can change on the remote host (for example official extension installs).
 */
export async function currentInventory(context: vscode.ExtensionContext): Promise<RemoteInventory | undefined> {
    const id = (await bundledRemote(context))?.id;
    const inventory = id ? await adapter.inspectRemote(id) : undefined;
    return inventory && inventory.protocolVersion >= REMOTE_PROTOCOL_VERSION ? inventory : undefined;
}

/** Remote extension readiness result. If not ready, reason holds the reason to show the user. inventory is the last state received by asking with the extension ID. */
export interface RemoteReadiness {
    ready: boolean;
    reason?: string;
    inventory?: RemoteInventory;
}

/**
 * Waits until the remote extension responds with the same protocol version as this extension. Call before using remote features (conversation history move, etc.).
 * It waits for the install started when the window opened (ensureRemoteExtension) to finish, so it does not install here.
 * If an older version is running, a newly installed version takes effect only after reloading the window.
 * Only an answer to this extension's own ID counts, so a remote extension with another ID that answers the shared ping is not taken as ready (see ensureRemoteExtension).
 * The shared ping is used only when the extension package has no remote extension info.
 */
export async function waitForRemoteExtension(context: vscode.ExtensionContext): Promise<RemoteReadiness> {
    const id = (await bundledRemote(context))?.id;
    const deadline = Date.now() + REMOTE_READY_TIMEOUT_MS;
    let last: RemotePing | undefined;
    let other: RemotePing | undefined;
    for (;;) {
        const status: RemoteStatus = id ? await probeRemote(id) : { ping: await adapter.pingRemote() };
        const own = id ? status.inventory : status.ping;
        last = own ?? last;
        other = own ? undefined : (status.ping ?? other);
        if (own && own.protocolVersion >= REMOTE_PROTOCOL_VERSION) {
            return { ready: true, inventory: status.inventory };
        }
        if (Date.now() >= deadline) {
            break;
        }
        await delay(PING_RETRY_MS);
    }
    logger().warn(`remote extension not ready (running: ${last ? `${last.version} protocol ${last.protocolVersion}` : '<none>'}${other ? `; another remote extension answers: ${other.version}` : ''})`);
    if (last) {
        return { ready: false, reason: 'An older remote extension is still running on the remote host. Reload the window and try again.' };
    }
    if (other) {
        return { ready: false, reason: 'Another copy of the remote extension is running on the remote host. Reload the window and try again.' };
    }
    return { ready: false, reason: 'The remote extension is not installed on the remote host yet. Wait for the installation to finish, or reload the window, and try again.' };
}
