/**
 * vscode adapter for the internet relay (local side). Handles the Remote-SSH proxy setting, the relay list setting, the relay host record and cleanup record, remote extension commands,
 * and restarting the remote server.
 */

import { logger } from 'airgap-agent-common/logger';
import { RELAY_EVENTS_COMMAND, RELAY_PREPARE_COMMAND, RELAY_RESTART_SERVER_COMMAND, RELAY_START_COMMAND, RELAY_STATUS_COMMAND, RELAY_STOP_COMMAND } from 'airgap-agent-common/relay';
import type { RelayEvents, RelayPrepareResult, RelayRemoteStatus, RelayStartResult, RelayTarget } from 'airgap-agent-common/relay';
import * as vscode from 'vscode';

import { REMOTE_SCHEME } from '../core/remote';
import { userDirFromGlobalStorage } from '../core/settings/service';
import { syncGlobalState } from '../core/sync';
import type { RelayHosts } from './model';
import { isSetupReopenRequest, parseEvents, parsePrepareResult, parseRelayHosts, parseRemoteStatus, parseStartResult, SSH_HTTP_PROXY_KEY, SSH_HTTPS_PROXY_KEY, SSH_SECTION } from './service';
import { recordCleanupEntries } from './uninstall';

export { SSH_HTTP_PROXY_SETTING, SSH_HTTPS_PROXY_SETTING } from './service';
/** Relay list setting that the user adds to. Kept in line with contributes.configuration in package.json. */
export const RELAY_SECTION = 'airgapAgent.relay';
const ADDITIONAL_DOMAINS_KEY = 'additionalDomains';
export const ADDITIONAL_DOMAINS_SETTING = `${RELAY_SECTION}.${ADDITIONAL_DOMAINS_KEY}`;
/** Relay host record, hosts for which the user chose not to use the relay (both synced by settings sync), reported domains, and the mute for notifications. */
const HOSTS_STATE = 'airgapAgent.relay.hosts';
const DECLINED_STATE = 'airgapAgent.relay.declined';
const NOTIFIED_STATE = 'airgapAgent.relay.notified';
const QUIET_STATE = 'airgapAgent.relay.quiet';
/** Request to reopen the setup page after the remote server is restarted ({ host, at }). */
const REOPEN_STATE = 'airgapAgent.relay.reopenSetup';
/** Number of reported domains to keep. */
const MAX_NOTIFIED = 500;
/** Waits for the remote server to stop, then reloads the window. The remote extension replies and stops the server 0.5 seconds later. */
const SERVER_STOP_WAIT_MS = 2000;
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const OPEN_SETTINGS_COMMAND = 'workbench.action.openSettings';

/** Remote authority of this window. Found from the remote folder or remote workspace file. undefined for a window with no folder open. */
export function windowAuthority(): string | undefined {
    const folder = (vscode.workspace.workspaceFolders ?? []).find((item) => item.uri.scheme === REMOTE_SCHEME);
    if (folder) {
        return folder.uri.authority;
    }
    const file = vscode.workspace.workspaceFile;
    return file?.scheme === REMOTE_SCHEME ? file.authority : undefined;
}

export function onDidChangeWindowFolders(listener: () => void): vscode.Disposable {
    return vscode.workspace.onDidChangeWorkspaceFolders(listener);
}

export function onDidChangeSettings(listener: (event: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration(listener);
}

/** Puts the relay host record and the record of hosts that opted out into settings sync, so that other machines see the same host the same way. */
export function syncRelayState(context: vscode.ExtensionContext): void {
    syncGlobalState(context, [HOSTS_STATE, DECLINED_STATE]);
}

/** Proxy setting value Remote-SSH actually uses (merged from all scopes). */
export function sshProxySettings(): { http: unknown; https: unknown } {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    return { http: config.get<unknown>(SSH_HTTP_PROXY_KEY), https: config.get<unknown>(SSH_HTTPS_PROXY_KEY) };
}

/** Proxy value written in the user settings. This extension edits only the user settings. */
export function userSshProxySettings(): { http: unknown; https: unknown } {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    return { http: config.inspect<unknown>(SSH_HTTP_PROXY_KEY)?.globalValue, https: config.inspect<unknown>(SSH_HTTPS_PROXY_KEY)?.globalValue };
}

export async function writeUserSshProxySettings(http: unknown, https: unknown): Promise<void> {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    await config.update(SSH_HTTP_PROXY_KEY, http, vscode.ConfigurationTarget.Global);
    await config.update(SSH_HTTPS_PROXY_KEY, https, vscode.ConfigurationTarget.Global);
}

/** Value of the setting for domains the user added. An empty list if it is not an array. The caller validates the entries. */
export function additionalDomains(): unknown[] {
    const value = vscode.workspace.getConfiguration(RELAY_SECTION).get<unknown>(ADDITIONAL_DOMAINS_KEY);
    return Array.isArray(value) ? value : [];
}

/** Appends one entry to the setting for domains the user added (user settings). Left as is if it is already there. */
export async function addAdditionalDomain(domain: string): Promise<void> {
    const current = additionalDomains();
    if (!current.includes(domain)) {
        await vscode.workspace.getConfiguration(RELAY_SECTION).update(ADDITIONAL_DOMAINS_KEY, [...current, domain], vscode.ConfigurationTarget.Global);
    }
}

export function relayHosts(context: vscode.ExtensionContext): RelayHosts {
    return parseRelayHosts(context.globalState.get<unknown>(HOSTS_STATE));
}

/** Saves the relay host record and also adds it to the cleanup record. Called before writing the proxy setting. */
export async function saveRelayHosts(context: vscode.ExtensionContext, hosts: RelayHosts): Promise<void> {
    await context.globalState.update(HOSTS_STATE, hosts);
    await updateCleanupRecord(context);
}

/**
 * Adds the turned-on host to the cleanup record in the extension install folder. When the extension is removed, VS Code runs the uninstall hook (src/uninstall.ts) at the next start,
 * and the hook removes only these values from the user settings. The relay continues even if this fails (only a log is written).
 * The values may also have to be removed after an update and before a remote window is opened, so this is also called when activated in a local window.
 */
export async function updateCleanupRecord(context: vscode.ExtensionContext): Promise<void> {
    const userDir = userDirFromGlobalStorage(context.globalStorageUri.fsPath);
    if (!userDir) {
        logger().warn(`relay: cannot find the user settings folder from ${context.globalStorageUri.fsPath}; the relay settings will stay if this extension is removed`);
        return;
    }
    try {
        if (await recordCleanupEntries(context.extensionPath, userDir, relayHosts(context))) {
            logger().info('relay: updated the cleanup record for removal');
        }
    } catch (err) {
        logger().warn(`relay: could not update the cleanup record in ${context.extensionPath}: ${err}`);
    }
}

function stringList(context: vscode.ExtensionContext, key: string): string[] {
    const value = context.globalState.get<unknown>(key);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function isDeclined(context: vscode.ExtensionContext, host: string): boolean {
    return stringList(context, DECLINED_STATE).includes(host);
}

/** Records the host as one where the user chose not to use the relay (declined), or removes it from the record. */
export async function setDeclined(context: vscode.ExtensionContext, host: string, declined: boolean): Promise<void> {
    const hosts = stringList(context, DECLINED_STATE);
    if (declined && !hosts.includes(host)) {
        await context.globalState.update(DECLINED_STATE, [...hosts, host]);
    } else if (!declined && hosts.includes(host)) {
        await context.globalState.update(DECLINED_STATE, hosts.filter((item) => item !== host));
    }
}

/** Records the keys in keys that have not been reported yet and returns them. An empty list if notifications are muted. */
export async function claimNotifications(context: vscode.ExtensionContext, keys: readonly string[]): Promise<string[]> {
    if (context.globalState.get<boolean>(QUIET_STATE) === true) {
        return [];
    }
    const notified = stringList(context, NOTIFIED_STATE);
    const fresh = keys.filter((key, index) => !notified.includes(key) && keys.indexOf(key) === index);
    if (fresh.length > 0) {
        await context.globalState.update(NOTIFIED_STATE, [...notified, ...fresh].slice(-MAX_NOTIFIED));
    }
    return fresh;
}

export async function silenceNotifications(context: vscode.ExtensionContext): Promise<void> {
    await context.globalState.update(QUIET_STATE, true);
}

/** Leaves a request to reopen the setup page after reconnecting. Clears the request if host is missing. */
export async function requestSetupReopen(context: vscode.ExtensionContext, host: string | undefined): Promise<void> {
    await context.globalState.update(REOPEN_STATE, host ? { host, at: Date.now() } : undefined);
}

/** If this host's request to reopen the setup page is within maxAgeMs, clears it and returns true. Requests of other hosts are kept. */
export async function takeSetupReopen(context: vscode.ExtensionContext, host: string, maxAgeMs: number): Promise<boolean> {
    const value = context.globalState.get<unknown>(REOPEN_STATE);
    if (!isSetupReopenRequest(value, host, Date.now(), maxAgeMs)) {
        return false;
    }
    await context.globalState.update(REOPEN_STATE, undefined);
    return true;
}

async function remoteCall<T>(command: string, request: unknown, parse: (value: unknown) => T | undefined): Promise<T> {
    const value = await vscode.commands.executeCommand<unknown>(command, request);
    const parsed = parse(value);
    if (parsed === undefined) {
        throw new Error(`the remote extension returned an invalid reply to ${command}`);
    }
    return parsed;
}

export function remotePrepare(renew: boolean): Promise<RelayPrepareResult> {
    return remoteCall(RELAY_PREPARE_COMMAND, { renew }, parsePrepareResult);
}

/** Remote relay state. Also receives the result of trying direct connections from the remote host to the destinations in probe (not checked if empty). */
export function remoteStatus(probe: RelayTarget[]): Promise<RelayRemoteStatus> {
    return remoteCall(RELAY_STATUS_COMMAND, { probe }, parseRemoteStatus);
}

export function remoteStart(port: number, domains: string[]): Promise<RelayStartResult> {
    return remoteCall(RELAY_START_COMMAND, { port, allowedDomains: domains }, parseStartResult);
}

export function remoteEvents(after: number): Promise<RelayEvents> {
    return remoteCall(RELAY_EVENTS_COMMAND, { after }, parseEvents);
}

export async function remoteStop(): Promise<void> {
    await vscode.commands.executeCommand(RELAY_STOP_COMMAND);
}

/**
 * Has the remote extension stop this window's remote server, waits for it to stop, then reloads the window. On reconnecting, Remote-SSH starts the server with the new proxy setting.
 * Other windows that use the same server are also disconnected and reconnect. If the remote extension cannot find the server, it throws and the window is not reloaded.
 */
export async function restartRemoteServer(): Promise<void> {
    await vscode.commands.executeCommand(RELAY_RESTART_SERVER_COMMAND);
    await new Promise((resolve) => setTimeout(resolve, SERVER_STOP_WAIT_MS));
    await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
}

/** Opens the relay list setting that the user adds to, in the settings view. */
export async function openAdditionalDomainsSetting(): Promise<void> {
    await vscode.commands.executeCommand(OPEN_SETTINGS_COMMAND, ADDITIONAL_DOMAINS_SETTING);
}

export async function confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/** Reports domains the remote host could not connect to directly. Returns the chosen action. */
export function showBlockedDomains(message: string, actions: string[]): Thenable<string | undefined> {
    return vscode.window.showWarningMessage(message, ...actions);
}

export function showRelayError(message: string): void {
    void vscode.window.showErrorMessage(message);
}
