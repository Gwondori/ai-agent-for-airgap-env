/**
 * vscode adapter for the remote installation of the official agent extensions. Handles the install command and the record of extensions marked as unused.
 */

import * as vscode from 'vscode';

import { syncGlobalState } from '../core/sync';

const INSTALL_EXTENSION_COMMAND = 'workbench.extensions.installExtension';
/** Error name VS Code uses to report a user cancellation. */
const CANCELED_ERROR_NAME = 'Canceled';
/** IDs (lowercase) of official extensions marked as unused. Put in settings sync so they look the same on other machines. */
const NOT_USED_STATE = 'airgapAgent.official.notUsed';

/** Adds the record of unused extensions to settings sync. */
export function syncOfficialState(context: vscode.ExtensionContext): void {
    syncGlobalState(context, [NOT_USED_STATE]);
}

/** List of IDs of official extensions marked as unused. */
export function notUsedExtensions(context: vscode.ExtensionContext): string[] {
    const value = context.globalState.get<unknown>(NOT_USED_STATE);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export async function saveNotUsedExtensions(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
    await context.globalState.update(NOT_USED_STATE, ids);
}

/**
 * Installs an extension from the Marketplace. Uses the same install path as the install button in the Extensions view.
 * In a remote window, a workspace-kind extension is installed on the remote VS Code Server. It is installed on the remote host even if it is installed only on the local machine.
 * If the remote server cannot reach the Marketplace, VS Code downloads on the local machine and uploads to the remote host to install.
 * If it exists on the remote host but is disabled, enable turns it on (confirmed in VS Code 1.151 code).
 */
export async function installFromMarketplace(id: string): Promise<void> {
    await vscode.commands.executeCommand(INSTALL_EXTENSION_COMMAND, id, { enable: true });
}

/** Whether the error came from a user cancellation. */
export function isCanceled(err: unknown): boolean {
    return err instanceof vscode.CancellationError || (err instanceof Error && (err.name === CANCELED_ERROR_NAME || err.message === CANCELED_ERROR_NAME));
}
