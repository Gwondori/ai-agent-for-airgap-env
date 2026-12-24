/**
 * Remote extension status check logic. Built only from pure functions so it can be tested without vscode.
 *
 * If remote extensions with different IDs are installed on the same remote host (publisher change, another build), they register the same shared commands
 * and whichever registers first takes over the commands. The local extension detects duplicates through the per-ID status command and removes them.
 * It also reports the remote extension of the pre-pivot design (airlock-remote) so it can be cleaned up.
 * It also reports the official agent extensions installed on the remote host (Claude Code, Codex), so the local extension can help install the missing ones.
 */

import { LEGACY_REMOTE_EXTENSION_NAME, OFFICIAL_EXTENSION_IDS, REMOTE_EXTENSION_NAME } from 'airgap-agent-common/remote';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

/** The part of an extension entry used for checks. Same shape as vscode.Extension. */
export interface ExtensionEntry {
    id: string;
    packageJSON: { name?: unknown; version?: unknown };
}

/** Finds extensions with the same name as the remote extension but a different ID. Extension IDs are case-insensitive. */
export function findDuplicates(ownId: string, extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    const own = ownId.toLowerCase();
    return extensions.filter((extension) => extension.packageJSON.name === REMOTE_EXTENSION_NAME && extension.id.toLowerCase() !== own).map(toInfo);
}

/** Finds the remote extension of the pre-pivot design. */
export function findLegacy(extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    return extensions.filter((extension) => extension.packageJSON.name === LEGACY_REMOTE_EXTENSION_NAME).map(toInfo);
}

/** Finds the official agent extensions. Extension IDs are case-insensitive. */
export function findOfficial(extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    const official = OFFICIAL_EXTENSION_IDS.map((id) => id.toLowerCase());
    return extensions.filter((extension) => official.includes(extension.id.toLowerCase())).map(toInfo);
}

function toInfo(extension: ExtensionEntry): RemoteExtensionInfo {
    return { id: extension.id, version: typeof extension.packageJSON.version === 'string' ? extension.packageJSON.version : '' };
}
