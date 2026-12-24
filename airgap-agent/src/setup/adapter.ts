/**
 * vscode adapter for installing the remote extension. Handles checking the remote extension state, installing the VSIX, and removing extensions.
 */

import { readFile } from 'node:fs/promises';

import { inventoryCommand, PING_COMMAND } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import type { BundledRemote } from './model';
import { parseBundledRemote, parseInventory } from './service';

const INSTALL_FROM_VSIX_COMMAND = 'workbench.extensions.command.installFromVSIX';
/** Maximum time to wait for the VSIX install. Includes the time to upload the file to the remote host. */
const INSTALL_TIMEOUT_MS = 120_000;
const TEXT_ENCODING = 'utf8';

/** Checks whether the file exists. */
export async function exists(file: string): Promise<boolean> {
    try {
        await vscode.workspace.fs.stat(vscode.Uri.file(file));
        return true;
    } catch {
        return false;
    }
}

/** Reads the remote extension info included in the extension package. undefined if absent. */
export async function readBundledRemote(file: string): Promise<BundledRemote | undefined> {
    try {
        return parseBundledRemote(JSON.parse(await readFile(file, TEXT_ENCODING)));
    } catch {
        return undefined;
    }
}

/**
 * Checks the remote extension state by extension ID. undefined if that extension is absent or does not respond.
 * Unlike the shared ping, a remote extension with a different ID cannot intercept the command.
 */
export async function inspectRemote(extensionId: string): Promise<RemoteInventory | undefined> {
    try {
        return parseInventory(await vscode.commands.executeCommand<unknown>(inventoryCommand(extensionId)));
    } catch {
        return undefined;
    }
}

/** Checks the remote extension state with the shared command. undefined if not installed or no response. */
export async function pingRemote(): Promise<RemotePing | undefined> {
    try {
        const ping = await vscode.commands.executeCommand<RemotePing | undefined>(PING_COMMAND);
        return typeof ping?.version === 'string' ? ping : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Installs a VSIX. Same command that `Extensions: Install from VSIX...` runs after picking a file.
 * In a remote window, the VSIX of a workspace-kind extension is installed on the remote VS Code Server. A local file is uploaded to the remote host, so this works even if the remote host is air-gapped.
 * Passing a VSIX URI to workbench.extensions.installExtension hung without a response in a remote window (observed on VS Code 1.142.0).
 * If the install does not finish, it is treated as a failure after the timeout.
 */
export async function installVsix(file: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`installing ${file} did not finish within ${INSTALL_TIMEOUT_MS}ms`)), INSTALL_TIMEOUT_MS);
    });
    try {
        await Promise.race([vscode.commands.executeCommand(INSTALL_FROM_VSIX_COMMAND, [vscode.Uri.file(file)]), timeout]);
    } finally {
        clearTimeout(timer);
    }
}
