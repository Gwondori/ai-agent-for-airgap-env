/**
 * Data types for the remote installation of the official agent extensions (Claude Code, Codex). Does not depend on the vscode API.
 *
 * Official extensions run in the remote extension host, so they must be installed on the remote VS Code Server.
 * If the remote host cannot reach the Marketplace, VS Code downloads on the local machine and uploads to the remote host to install (default VS Code behavior). Updates work the same way.
 */

/** Agent that uses an official extension. */
export type OfficialAgent = 'claude' | 'codex';

/** Official agent extension. */
export interface OfficialExtension {
    agent: OfficialAgent;
    /** Extension ID (`<publisher>.<name>`). */
    id: string;
    /** Display name. */
    name: string;
}

/** Install attempt made in this window. */
export interface InstallRun {
    installing: boolean;
    /** Failure reason. undefined if none. */
    error: string | undefined;
}

/** Remote state of one official extension. */
export interface OfficialItem extends OfficialExtension {
    /** Version enabled in the remote extension host. undefined if none. */
    version: string | undefined;
    installing: boolean;
    /** Reason the last install attempt failed. undefined if currently installed. */
    error: string | undefined;
    /** The user chose not to use it ([Don't Use]). Applies to all hosts. */
    notUsed: boolean;
}

/** Remote install state of the official extensions. known is false if the remote extension has not responded yet. */
export interface OfficialStatus {
    known: boolean;
    /** Remote host name. undefined if unknown. */
    host: string | undefined;
    /** Reason the remote state could not be checked. undefined while checking and once the state is known. */
    error: string | undefined;
    items: OfficialItem[];
}
