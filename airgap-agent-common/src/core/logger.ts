/**
 * Shared logger of the extensions.
 *
 * Uses a VS Code `LogOutputChannel` and follows the log level setting of the Output panel as is.
 * Each extension bundles this module, so a separate channel is created for each extension.
 */

import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

/** Initializes the logger. The channel name is the extension's `displayName`. */
export function initLogger(context: vscode.ExtensionContext): vscode.LogOutputChannel {
    const name: string = context.extension.packageJSON.displayName ?? context.extension.id;
    channel = vscode.window.createOutputChannel(name, { log: true });
    context.subscriptions.push(channel);
    return channel;
}

/** Returns the initialized logger. Throws if called before initialization. */
export function logger(): vscode.LogOutputChannel {
    if (!channel) {
        throw new Error('logger is not initialized');
    }
    return channel;
}
