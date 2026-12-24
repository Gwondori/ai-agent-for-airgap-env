/**
 * Domain data types for the pre-pivot approach (old Airlock extension). Does not depend on the vscode API.
 *
 * Old Airlock ran the official extensions locally and sent only files and commands to the remote host. This extension runs the official extensions on the remote host,
 * so it has to find and clean up or move the extensions, settings, files and conversation history that old Airlock left behind.
 */

import type { LegacyRemoteData } from 'airgap-agent-common/legacy';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

/** The part of an extension list entry used for detection. Same shape as vscode.Extension. */
export interface ExtensionEntry {
    id: string;
    packageJSON: { name?: unknown; version?: unknown; contributes?: unknown };
}

/** One installed old Airlock extension. */
export interface LegacyExtension {
    id: string;
    version: string;
}

/** An entry of claudeCode.environmentVariables. */
export interface EnvironmentVariable {
    name: string;
    value: string;
}

/** Current values of the official extension user settings that old Airlock may have changed. */
export interface AgentSettings {
    /** claudeCode.claudeProcessWrapper. */
    claudeWrapper: string | undefined;
    /** claudeCode.environmentVariables. */
    claudeEnvironment: EnvironmentVariable[];
    /** chatgpt.cliExecutable. */
    codexExecutable: string | undefined;
}

/** Settings cleanup plan. */
export interface SettingsCleanup {
    /** Clear claudeCode.claudeProcessWrapper. */
    clearClaudeWrapper: boolean;
    /** claudeCode.environmentVariables without the old wrapper-only entries. undefined if nothing needs to change. */
    claudeEnvironment: EnvironmentVariable[] | undefined;
    /** Clear chatgpt.cliExecutable. */
    clearCodexExecutable: boolean;
    /**
     * User CLI paths that old Airlock had moved behind the wrapper. They are only reported, not restored.
     * The local paths in these settings are also passed to the remote window, so the official extension running on the remote host cannot find them and fails to start.
     */
    previousCliPaths: string[];
}

/** The part of old session metadata (`shadows/<dirName>.json`) needed for conversation history migration. */
export interface LegacySession {
    /** shadow directory name. A hash of the remote host and remote path. */
    dirName: string;
    /** Path of the shadow directory that was the working folder of the local CLI. Same as the cwd value in the conversation history. */
    shadowPath: string;
    remoteAuthority: string;
    /** POSIX path of the remote project. */
    remotePath: string;
}

/** Settings cleanup state. What was cleaned up is stored so that it can be shown even after the window is reopened. */
export interface SettingsStatus {
    /** Names of the settings whose old wrapper was cleared. */
    cleaned: string[];
    /** Names of the settings that could not be changed. */
    failed: string[];
    /** User CLI paths that were not restored. */
    previousCliPaths: string[];
    /** After the cleanup, an old extension in another window or profile changed the settings again (reverted). */
    cameBack: boolean;
    /** Cleaned up in this window. The window must be reopened for it to take effect in an already running official extension. */
    cleanedInThisWindow: boolean;
}

/** Result of the old Airlock check. */
export interface LegacyStatus {
    /** Old extensions installed in this profile and not yet removed. */
    installed: LegacyExtension[];
    /** An old extension was removed while this window was running. The window must be reopened for it to go away. */
    removedInThisWindow: boolean;
    /** IDs of old extensions that could not be removed. */
    removeFailed: string[];
    /** This window started with an old extension present. Settings cleanup is done after the window is reopened. */
    blocked: boolean;
    settings: SettingsStatus;
    /** Old Airlock leftovers on this window's remote host. undefined for a local window or if not checked yet. */
    remote: RemoteLegacyStatus | undefined;
}

/** Old Airlock leftovers on the remote host (old remote extension, ~/.airlock/codex). Checked after the remote extension responds. */
export interface RemoteLegacyStatus {
    /** Remote host name. */
    host: string;
    /** Old remote extensions that remain and have not been removed in this window yet. */
    extensions: RemoteExtensionInfo[];
    /** State of the old Codex directory and old exec-server. undefined if it could not be checked. */
    data: LegacyRemoteData | undefined;
    /** Cleanup is in progress. */
    cleaning: boolean;
    /** Cleanup finished in this window. */
    cleaned: boolean;
    /** Reason the cleanup failed. */
    error: string | undefined;
}
