/**
 * Logic for installing the remote extension. Built only from pure functions so it can be tested without vscode or the file system.
 *
 * The local extension package includes the remote extension VSIX. In a remote window, if the remote extension is missing or outdated, it is installed from that VSIX.
 */

import { REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteExtensionInfo, RemoteInventory, RemotePing } from 'airgap-agent-common/remote';

import type { BundledRemote } from './model';

const VERSION_SEPARATOR = '.';

/** Compares dot-separated numeric versions. Negative if a is smaller, 0 if equal, positive if larger. Non-numeric parts count as 0. */
export function compareVersions(a: string, b: string): number {
    const left = a.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    const right = b.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * Checks whether the remote extension must be installed or updated. installed is undefined if it is not installed.
 * A build that changed the protocol without bumping the extension version (during development) must also be reinstalled, so it installs even when only the protocol version is lower.
 */
export function needsRemoteInstall(installed: RemotePing | undefined, bundled: string): boolean {
    return installed === undefined || compareVersions(installed.version, bundled) < 0 || installed.protocolVersion < REMOTE_PROTOCOL_VERSION;
}

function isExtensionInfo(value: unknown): value is RemoteExtensionInfo {
    const info = value as RemoteExtensionInfo | null;
    return typeof info === 'object' && info !== null && typeof info.id === 'string' && typeof info.version === 'string';
}

function extensionInfos(value: unknown): RemoteExtensionInfo[] {
    return Array.isArray(value) ? value.filter(isExtensionInfo) : [];
}

/** Validates the per-extension-ID status response. undefined if the format is wrong. */
export function parseInventory(raw: unknown): RemoteInventory | undefined {
    if (!isExtensionInfo(raw)) {
        return undefined;
    }
    const inventory = raw as Partial<RemoteInventory>;
    if (typeof inventory.protocolVersion !== 'number') {
        return undefined;
    }
    const conflicts = Array.isArray(inventory.conflicts) ? inventory.conflicts.filter((command): command is string => typeof command === 'string') : [];
    return { ...(inventory as RemoteInventory), duplicates: extensionInfos(inventory.duplicates), legacy: extensionInfos(inventory.legacy), conflicts, official: extensionInfos(inventory.official) };
}

/** Validates the remote extension info written by the packaging script. undefined if the format is wrong. */
export function parseBundledRemote(raw: unknown): BundledRemote | undefined {
    const info = raw as { version?: unknown; id?: unknown } | null;
    return typeof info?.version === 'string' && typeof info.id === 'string' ? { version: info.version, id: info.id } : undefined;
}
