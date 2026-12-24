/**
 * Shared contract between the local extension (UI) and the remote extension (workspace).
 *
 * The local extension calls the remote extension (in the remote extension host) with `vscode.commands.executeCommand`.
 * Requests and responses are serialized as JSON between extension hosts, so only serializable values are used.
 * This module does not depend on vscode.
 */

import { CLAUDE_CODE_EXTENSION_ID } from '../claude-code/model';
import { CODEX_EXTENSION_ID } from '../codex/cli';

/** Status command ID registered by the remote extension. The local extension checks whether it is installed and its version, and installs or updates it automatically. */
export const PING_COMMAND = 'airgapAgentRemote.ping';

/**
 * Version of the contract between the local and remote extensions. Increase it when the contract changes.
 * 2: added the Claude Code conversation history move commands (`airgap-agent-common/claude-code`).
 * 3: added the commands that inspect and clean up old Airlock remote data (`airgap-agent-common/legacy`).
 * 4: added the Codex conversation history move commands (`airgap-agent-common/codex`).
 * 5: added the conversation retention period (`ClaudeLocation.retention`) to the Claude Code location response.
 * 6: added the internet relay commands (`airgap-agent-common/relay`).
 * 7: internet relay tunnel wire protocol 2 (accepted, bye, data frames). The tunnel does not tell the remote host when the local side closes.
 * 8: added the official extensions installed on the remote host (`RemoteInventory.official`) to the per-extension-ID status response.
 */
export const REMOTE_PROTOCOL_VERSION = 8;

/** Status response. */
export interface RemotePing {
    /** Remote extension version. */
    version: string;
    /** Protocol version (`REMOTE_PROTOCOL_VERSION`). */
    protocolVersion: number;
}

/**
 * Remote extension name (without the publisher). If two or more extensions with this name and different IDs exist on the same remote host, it is treated as a duplicate install.
 * Duplicated extensions register the same shared commands (`ping` etc.), so whichever registers first takes over the commands.
 */
export const REMOTE_EXTENSION_NAME = 'ai-agent-for-airgap-env-remote';

/** Name of the remote extension of the pre-pivot design (Airlock). If it remains, it is reported as a cleanup target. */
export const LEGACY_REMOTE_EXTENSION_NAME = 'airlock-remote';

/** Official agent extensions that run in the remote extension host. The remote extension reports whether they are installed, and the local extension helps install them from the setup page. */
export const OFFICIAL_EXTENSION_IDS: readonly string[] = [CLAUDE_CODE_EXTENSION_ID, CODEX_EXTENSION_ID];

/** Suffix of the per-extension-ID status command name. */
const INVENTORY_COMMAND_SUFFIX = 'inventory';

/**
 * Per-extension-ID status command ID (`<extension ID>.inventory`). Unlike the shared commands, it does not collide with remote extensions of other IDs,
 * so even if a duplicate install takes over the shared commands, the local extension can ask the extension it wants directly. It must also be declared in the remote extension's `package.json`.
 */
export function inventoryCommand(extensionId: string): string {
    return `${extensionId}.${INVENTORY_COMMAND_SUFFIX}`;
}

/** One extension in the remote extension host. */
export interface RemoteExtensionInfo {
    id: string;
    version: string;
}

/** Per-extension-ID status response. The same information as the shared `ping`, plus duplicate installs, old extensions and command conflicts. */
export interface RemoteInventory extends RemotePing {
    /** ID of the extension that responded. */
    id: string;
    /** Remote extensions with other IDs in the same remote extension host. The local extension removes them. */
    duplicates: RemoteExtensionInfo[];
    /** Remote extension of the pre-pivot design (`airlock-remote`) still present in the same remote extension host. */
    legacy: RemoteExtensionInfo[];
    /** Shared commands that another extension registered first so this extension could not register them. They disappear after the duplicate is removed and the window is reopened. */
    conflicts: string[];
    /** Official agent extensions enabled in the remote extension host (`OFFICIAL_EXTENSION_IDS`). Disabled extensions are not included. Present since protocol version 8. */
    official: RemoteExtensionInfo[];
}
