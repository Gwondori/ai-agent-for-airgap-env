/**
 * Entry point of AI Agent for Airgap Env. Only registers commands and decides the order.
 *
 * Works only in a remote window. In a local window it does nothing besides the command notice.
 * 1) Old Airlock check: if the old extension is enabled, this extension's features stop. Leftover settings are cleaned up.
 * 2) Setup page: guides removing the old extension, reopening the window, and moving conversation history (Claude Code, Codex) left on the local machine. Runs even if the old extension exists.
 * 3) Installs and updates the remote extension.
 * 4) Internet relay: if enabled for this window's Remote-SSH host, attaches to the remote extension and forwards allowed domains to this local machine.
 * 5) If the official extensions (Claude Code, Codex) are missing on the remote host, the setup page helps install them (only when the user clicks).
 * Hosts with the relay on are also recorded in the uninstall cleanup record from a local window. When the extension is removed, the uninstall hook (uninstall.ts) removes that proxy setting.
 */

import * as path from 'node:path';

import { initLogger, logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { ClaudeMigration } from './claude-code/migration/controller';
import { CodexMigration } from './codex/migration/controller';
import { LegacyGuard } from './legacy/controller';
import { OfficialExtensions } from './official/controller';
import { updateCleanupRecord } from './relay/adapter';
import { RelayController } from './relay/controller';
import { ensureRemoteExtension } from './setup/controller';
import { OPEN_SETUP_COMMAND, SetupWizard } from './wizard/controller';

const LOCAL_WINDOW_MESSAGE = 'Airgap Agent works in remote windows. Open a remote folder (for example with Remote-SSH) and run this command there.';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logger().info(`activated version=${context.extension.packageJSON.version} remote=${vscode.env.remoteName ?? '<local>'}`);
    void updateCleanupRecord(context);
    if (!vscode.env.remoteName) {
        context.subscriptions.push(vscode.commands.registerCommand(OPEN_SETUP_COMMAND, () => vscode.window.showInformationMessage(LOCAL_WINDOW_MESSAGE)));
        return;
    }
    const legacy = new LegacyGuard(context);
    const sessions = () => legacy.savedSessions();
    const migration = new ClaudeMigration(context.globalStorageUri.fsPath, sessions);
    const codexMigration = new CodexMigration(context.globalStorageUri.fsPath, sessions, { extensionsDir: path.dirname(context.extensionPath), clientVersion: context.extension.packageJSON.version });
    const relay = new RelayController(context);
    const official = new OfficialExtensions(context);
    const wizard = new SetupWizard(context, legacy, migration, codexMigration, relay, official);
    context.subscriptions.push(legacy, relay, official, wizard, vscode.commands.registerCommand(OPEN_SETUP_COMMAND, () => wizard.open()));
    const ready = await legacy.start();
    // Do not wait for the setup page, because it scans local conversation history and would delay activation.
    wizard.start().catch((err) => logger().error(`setup wizard failed: ${err}`));
    if (!ready) {
        return;
    }
    // Do not wait for the remote extension install, because it involves a file transfer and would delay activation.
    ensureRemoteExtension(context).catch((err) => logger().error(`remote setup failed: ${err}`));
    // The relay waits for the remote extension to be ready by itself. Do not turn it on if old Airlock exists.
    relay.start();
}
