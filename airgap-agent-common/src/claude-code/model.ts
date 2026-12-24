/**
 * Claude Code specific contract between the local and remote extensions. Used for moving conversation history.
 *
 * The local extension reads and writes remote files directly with `vscode.workspace.fs`. Only values that are known only in the remote extension host (the remote CLI config directory,
 * the real path of the remote path) and things the VS Code file system API cannot do (setting modification times) are left to these commands.
 * Requests and responses are serialized as JSON between extension hosts, so only serializable values are used. This module does not depend on vscode.
 */

/** Official Claude Code extension ID. */
export const CLAUDE_CODE_EXTENSION_ID = 'anthropic.claude-code';

/** Command that looks up the remote Claude Code location. The request is `ClaudeLocationRequest` and the response is `ClaudeLocation`. */
export const CLAUDE_LOCATION_COMMAND = 'airgapAgentRemote.claudeLocation';

export interface ClaudeLocationRequest {
    /** POSIX absolute path of the remote project folder. */
    projectPath: string;
}

export interface ClaudeLocation {
    /** Absolute path of the remote CLI config directory (`CLAUDE_CONFIG_DIR`, or `~/.claude` if not set). Conversation history is under `projects/` in it. */
    configDir: string;
    /** Real path of the project folder. The CLI builds the conversation history folder name from the real path (`process.cwd()`). If it cannot be resolved, it is the requested path as is. */
    projectPath: string;
    /** Conversation retention period of the remote CLI. Present since protocol version 5. */
    retention: ClaudeRetention;
}

/**
 * Kind of setting that decided the retention period. In CLI settings priority order, highest first: managed > local > project > user, and `default` if none has it.
 * - managed: managed policy files (`managed-settings.json`, `managed-settings.d`). The user cannot change them.
 * - local: `.claude/settings.local.json` of the project
 * - project: `.claude/settings.json` of the project
 * - user: `settings.json` in the CLI config directory
 */
export type ClaudeRetentionSource = 'managed' | 'local' | 'project' | 'user' | 'default';

/**
 * Period (`cleanupPeriodDays`) for which the remote CLI keeps conversation history. At startup the CLI deletes conversations not used within this period.
 * This extension only reads this setting and does not change it. Managed settings delivered from a server cannot be seen by the remote extension, so they are not reflected.
 */
export interface ClaudeRetention {
    days: number;
    source: ClaudeRetentionSource;
    /** POSIX absolute path of the settings file that decided the value. Absent for `default`. */
    file?: string;
    /** POSIX absolute path of the user settings file. This is the file to open when the user changes the retention period. */
    userSettingsFile: string;
}

/**
 * Command that sets modification times of remote files. The request is `SetModifiedTimesRequest` and the response is `SetModifiedTimesResult`.
 * It keeps the local original's modification time on the moved conversation history, so the conversation list shows the original date instead of the move date.
 * The remote extension only changes files under `projects/` of the remote CLI config directory.
 */
export const SET_MODIFIED_TIMES_COMMAND = 'airgapAgentRemote.claudeSetModifiedTimes';

export interface ModifiedTime {
    /** POSIX absolute path of the remote file. */
    path: string;
    /** Modification time (milliseconds, Unix time). */
    mtimeMs: number;
}

export interface SetModifiedTimesRequest {
    files: ModifiedTime[];
}

export interface SetModifiedTimesResult {
    /** Paths of files that could not be changed. */
    failed: string[];
}
