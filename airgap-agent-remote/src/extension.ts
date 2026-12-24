/**
 * Remote extension entry point for AI Agent for Airgap Env. Runs in the remote extension host and handles requests from the local extension:
 * status checks, conversation history (Claude Code, Codex) migration, and cleanup of old Airlock leftovers on the remote host.
 * It also owns the remote side of the internet relay (proxy and tunnel entrance). If the remote server started with the relay settings, the proxy opens as soon as the window opens.
 */

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import { CODEX_INDEX_COMMAND, CODEX_LOCATION_COMMAND } from 'airgap-agent-common/codex';
import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import { initLogger, logger } from 'airgap-agent-common/logger';
import { RELAY_EVENTS_COMMAND, RELAY_PREPARE_COMMAND, RELAY_RESTART_SERVER_COMMAND, RELAY_START_COMMAND, RELAY_STATUS_COMMAND, RELAY_STOP_COMMAND } from 'airgap-agent-common/relay';
import { inventoryCommand, PING_COMMAND, REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { claudeLocation, setModifiedTimes } from './claude-code/controller';
import { codexIndex, codexLocation } from './codex/controller';
import { findDuplicates, findLegacy, findOfficial } from './inventory/service';
import { cleanLegacyRemoteData, legacyRemoteData } from './legacy/controller';
import { RelayServer } from './relay/controller';

export function activate(context: vscode.ExtensionContext): void {
    initLogger(context);
    const ping: RemotePing = { version: context.extension.packageJSON.version, protocolVersion: REMOTE_PROTOCOL_VERSION };
    logger().info(`remote extension ${ping.version} active platform=${process.platform}`);
    // Register the per-extension-ID status command first. Even if a remote extension with another ID takes the shared commands first,
    // the local extension can still detect the duplicate through this command and remove it.
    const conflicts: string[] = [];
    const relay = new RelayServer(context.globalStorageUri.fsPath);
    context.subscriptions.push(relay);
    context.subscriptions.push(vscode.commands.registerCommand(inventoryCommand(context.extension.id), (): RemoteInventory => ({
        ...ping,
        id: context.extension.id,
        duplicates: findDuplicates(context.extension.id, vscode.extensions.all),
        legacy: findLegacy(vscode.extensions.all),
        conflicts: [...conflicts],
        official: findOfficial(vscode.extensions.all),
    })));
    const shared: [string, (...args: unknown[]) => unknown][] = [
        [PING_COMMAND, () => ping],
        [CLAUDE_LOCATION_COMMAND, (request) => claudeLocation(request)],
        [SET_MODIFIED_TIMES_COMMAND, (request) => setModifiedTimes(request)],
        [CODEX_LOCATION_COMMAND, () => codexLocation()],
        [CODEX_INDEX_COMMAND, (request) => codexIndex(request, ping.version)],
        [LEGACY_REMOTE_DATA_COMMAND, () => legacyRemoteData()],
        [CLEAN_LEGACY_REMOTE_DATA_COMMAND, () => cleanLegacyRemoteData()],
        [RELAY_PREPARE_COMMAND, (request) => relay.prepare(request)],
        [RELAY_STATUS_COMMAND, (request) => relay.status(request)],
        [RELAY_START_COMMAND, (request) => relay.start(request)],
        [RELAY_EVENTS_COMMAND, (request) => relay.events(request)],
        [RELAY_STOP_COMMAND, () => relay.stop()],
        [RELAY_RESTART_SERVER_COMMAND, () => relay.restartServer()],
    ];
    // Shared commands are registered one by one. Even if another extension already registered one, the rest and the status command must still work.
    for (const [command, handler] of shared) {
        try {
            context.subscriptions.push(vscode.commands.registerCommand(command, handler));
        } catch (err) {
            conflicts.push(command);
            logger().warn(`command ${command} is already registered by another extension: ${err}`);
        }
    }
    relay.init().catch((err) => logger().error(`relay: could not start: ${err}`));
}
