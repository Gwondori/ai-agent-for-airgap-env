/**
 * Contract between the local and remote extensions for cleaning up old Airlock leftovers on the remote host.
 *
 * The old remote extension (`airlock-remote`) kept Codex executables per version under `~/.airlock/codex` in the remote home and started
 * an exec-server for each extension host (the exec-server pid was written to `run/<extension host pid>.pid`). The local extension removes the old extension with a VS Code command,
 * and only the cleanup of remote files and processes is left to the remote extension through these commands. The remote extension decides the cleanup target path from the remote home and does not take it from the request.
 * Requests and responses are serialized as JSON between extension hosts, so only serializable values are used. This module does not depend on vscode.
 */

/** Command that inspects old Airlock data on the remote host. It has no request and the response is `LegacyRemoteData`. */
export const LEGACY_REMOTE_DATA_COMMAND = 'airgapAgentRemote.legacyRemoteData';

/** Command that cleans up old Airlock data on the remote host. It has no request and the response is `LegacyRemoteCleanup`. */
export const CLEAN_LEGACY_REMOTE_DATA_COMMAND = 'airgapAgentRemote.cleanLegacyRemoteData';

export interface LegacyRemoteData {
    /** Absolute path of the old Codex directory (`~/.airlock/codex`). */
    path: string;
    /** The directory exists. */
    exists: boolean;
    /** Total size of files in the directory (bytes). */
    bytes: number;
    /** Number of exec-servers whose owner (the extension host that ran the old remote extension) is alive. Old Airlock is in use from another window or machine. */
    inUse: number;
    /** Number of exec-servers left without an owner. They are stopped during cleanup. */
    orphaned: number;
}

export interface LegacyRemoteCleanup {
    /** The directory was deleted. True if it did not exist to begin with. */
    removed: boolean;
    /** Number of exec-servers stopped. */
    stopped: number;
    /** Reason it could not be deleted. Present only when `removed` is false. */
    reason?: string;
}
