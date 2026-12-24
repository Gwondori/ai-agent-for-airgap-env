/*
 * Shared functions for extension management. Kept in one place so several domains call the VS Code extension manager the same way.
 */

import * as vscode from 'vscode';

/** VS Code command that removes an installed extension by ID. Covers both the local and remote extension managers. */
const UNINSTALL_EXTENSION_COMMAND = 'workbench.extensions.uninstallExtension';

/**
 * Removes an installed extension by ID. It targets extensions installed locally and on the remote host, so a remote window can also remove the remote extension.
 * A running extension goes away only after the window is reloaded. Once removed, VS Code deletes that extension's storage (globalStorage).
 */
export async function uninstallExtension(extensionId: string): Promise<void> {
    await vscode.commands.executeCommand(UNINSTALL_EXTENSION_COMMAND, extensionId);
}
