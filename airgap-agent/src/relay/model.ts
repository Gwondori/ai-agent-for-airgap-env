/**
 * Data types for the internet relay (local side). Does not depend on the vscode API.
 *
 * The unit of turning on is a Remote-SSH host. Turning on writes the remote loopback proxy address into the per-host Remote-SSH proxy setting and
 * records the host and port this extension turned on (synced to other machines through settings sync). The relay counts as on only when the record
 * and the Remote-SSH setting match. If the user changed that setting to another value, the user's value is followed and left alone. If the setting
 * is missing altogether (the user removed it, or the extension was removed and installed again), the relay counts as off.
 *
 * VS Code does not remove user settings when an extension is removed. So the written values are also kept in a record file in the extension install folder, and the uninstall hook removes only those values.
 */

import type { RelayInternet, RelayProxyState } from 'airgap-agent-common/relay';

/** One host for which this extension turned on the relay. */
export interface RelayHostRecord {
    /** Proxy port on the remote 127.0.0.1. */
    port: number;
}

/** Record per Remote-SSH host name (the key in the setting). */
export type RelayHosts = Record<string, RelayHostRecord>;

/**
 * One entry of the cleanup record: a value this extension wrote into the Remote-SSH proxy setting.
 * When the extension is removed, VS Code runs the uninstall hook at the next start, and the hook removes from the user settings only entries identical to this value.
 */
export interface RelayCleanupEntry {
    /** VS Code user settings folder (`<user data>/User`). Profile settings are in `profiles/<id>/settings.json` below it. */
    userDir: string;
    /** Remote-SSH host name (the key in the setting). */
    host: string;
    /** The proxy address that was written. */
    url: string;
}

/** Cleanup record kept in the extension install folder. The uninstall hook cannot read the vscode API or globalState, so it is kept as a file. */
export interface RelayCleanupRecord {
    entries: RelayCleanupEntry[];
}

/** Result of comparing this extension's record with the Remote-SSH setting. */
export type RelayConfigState = 'off' | 'on' | 'overridden';

/**
 * Relay state of this window.
 * - unsupported: not a Remote-SSH window.
 * - off: not turned on.
 * - overridden: turned on, but the user changed the Remote-SSH proxy setting to another value. The user's setting is followed.
 * - restart: the setting is written but the remote server did not start with it. The remote server must be restarted.
 * - connecting: connecting to the remote extension.
 * - on: relaying. Requests are served by this window (serving) or another window on the same host (standby).
 * - conflict: another program or another user uses that port. Switch to another port.
 * - error: could not connect.
 */
export type RelayState = 'unsupported' | 'off' | 'overridden' | 'restart' | 'connecting' | 'on' | 'conflict' | 'error';

export interface RelayStatus {
    state: RelayState;
    /** Remote-SSH host name. undefined when unsupported. */
    host: string | undefined;
    port: number | undefined;
    /** Remote proxy state (when on). */
    proxy: RelayProxyState | undefined;
    /** Error or guidance. */
    message: string | undefined;
    /** Turning on, turning off, or restarting is in progress. */
    busy: boolean;
    /** How the remote host reaches the internet (checked while off). When blocked, turning on the relay is a required task. */
    internet: RelayInternet;
    /** The user chose not to use the relay on this host (turned off or [Don't Use Relay]). Even when blocked, it is not a required task. */
    declined: boolean;
    /** Domains the user added to the built-in list (as in the setting). */
    addedDomains: string[];
    /** Destinations that were off the relay list, so the remote host connected directly, and could not be reached, while this window was relaying. Oldest first. */
    blocked: RelayBlocked[];
}

/** One destination that was off the relay list, so the remote host connected directly, and could not be reached. */
export interface RelayBlocked {
    host: string;
    port: number;
    /** The name to show and the entry to add to the relay list (`host` or `host:port`). */
    domain: string;
    /** Whether the name can be used as a relay list entry (not for IPv6 addresses, for example). */
    relayable: boolean;
}

/** Tunnel entrance address. */
export interface RelayEndpoint {
    host: string;
    port: number;
}
