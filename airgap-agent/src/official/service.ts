/**
 * Logic for the remote installation of the official agent extensions. Built only from pure functions so it can be tested without vscode.
 */

import { CLAUDE_CODE_EXTENSION_ID } from 'airgap-agent-common/claude-code';
import { CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

import type { InstallRun, OfficialAgent, OfficialExtension, OfficialItem } from './model';

/** Official extensions that can be installed on the remote host. Shown in this order. */
export const OFFICIAL_EXTENSIONS: readonly OfficialExtension[] = [
    { agent: 'claude', id: CLAUDE_CODE_EXTENSION_ID, name: 'Claude Code' },
    { agent: 'codex', id: CODEX_EXTENSION_ID, name: 'Codex' },
];

/** Official extension of the agent. */
export function officialExtension(agent: OfficialAgent): OfficialExtension | undefined {
    return OFFICIAL_EXTENSIONS.find((extension) => extension.agent === agent);
}

/** Version of that extension in the list of extensions enabled on the remote host. undefined if absent. Extension IDs are case-insensitive. */
export function installedVersion(installed: readonly RemoteExtensionInfo[], id: string): string | undefined {
    const wanted = id.toLowerCase();
    return installed.find((info) => info.id.toLowerCase() === wanted)?.version;
}

/** Agents among the given ones whose official extension is not enabled on the remote host. */
export function missingAgents(installed: readonly RemoteExtensionInfo[], agents: readonly OfficialAgent[]): OfficialAgent[] {
    return agents.filter((agent) => {
        const extension = officialExtension(agent);
        return extension !== undefined && installedVersion(installed, extension.id) === undefined;
    });
}

/**
 * Builds the state of each official extension from the remote state, install attempts in this window, and the IDs marked as unused.
 * If it is currently installed, past failures are not shown. Extension IDs are case-insensitive.
 */
export function officialItems(installed: readonly RemoteExtensionInfo[], runs: ReadonlyMap<OfficialAgent, InstallRun>, notUsed: readonly string[]): OfficialItem[] {
    const skipped = notUsed.map((id) => id.toLowerCase());
    return OFFICIAL_EXTENSIONS.map((extension) => {
        const run = runs.get(extension.agent);
        const version = installedVersion(installed, extension.id);
        return { ...extension, version, installing: run?.installing ?? false, error: version === undefined ? run?.error : undefined, notUsed: skipped.includes(extension.id.toLowerCase()) };
    });
}

/** Adds to (notUsed) or removes from the list of IDs marked as unused. Stored in lowercase; returns the same list if nothing changes. */
export function withNotUsed(list: readonly string[], id: string, notUsed: boolean): readonly string[] {
    const key = id.toLowerCase();
    const has = list.some((item) => item.toLowerCase() === key);
    if (notUsed) {
        return has ? list : [...list, key];
    }
    return has ? list.filter((item) => item.toLowerCase() !== key) : list;
}
