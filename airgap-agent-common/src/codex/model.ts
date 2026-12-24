/**
 * Codex specific contract between the local and remote extensions. Used for moving conversation history.
 *
 * The local extension reads and writes remote files directly with `vscode.workspace.fs`. Only values that are known only in the remote extension host (the remote Codex home,
 * the CLI of the remote official Codex extension) and things the VS Code file system API cannot do (setting modification times, refreshing the remote Codex index) are left to these commands.
 * Requests and responses are serialized as JSON between extension hosts, so only serializable values are used. This module does not depend on vscode.
 */

/** Command that looks up the remote Codex location. It has no request and the response is `CodexLocation`. */
export const CODEX_LOCATION_COMMAND = 'airgapAgentRemote.codexLocation';

export interface CodexLocation {
    /** Absolute path of the Codex home (`CODEX_HOME`, or `~/.codex` if not set) that the official Codex extension on the remote host passes to the CLI. */
    codexHome: string;
    /** Path of the CLI run by the official Codex extension on the remote host. Absent if the extension is missing or the CLI cannot be found. */
    cliPath?: string;
    /** Version of the official Codex extension on the remote host. Absent if the extension is missing. */
    extensionVersion?: string;
}

/**
 * Command that refreshes the remote Codex index. The request is `CodexIndexRequest` and the response is `CodexIndexResult`.
 * After setting the local original's modification time on the moved conversation files, it has the remote CLI (app-server) read the conversations so they enter the index (state DB), and moves the names.
 * The official extension reads the conversation list only from the index, so moving only the files does not make them appear in the list. The remote extension only changes files under `sessions/` and `archived_sessions/` of the Codex home.
 */
export const CODEX_INDEX_COMMAND = 'airgapAgentRemote.codexIndex';

export interface CodexIndexThread {
    /** Conversation (thread) ID. */
    threadId: string;
    /** Conversation file path relative to the Codex home. The separator is `/`. */
    relativePath: string;
    /** Modification time to set (milliseconds, Unix time). It becomes the last-used time in the conversation list. */
    mtimeMs: number;
    /** Conversation name. Absent if the user did not name it. */
    name?: string;
}

export interface CodexIndexRequest {
    threads: CodexIndexThread[];
}

export interface CodexIndexedThread {
    threadId: string;
    /** Confirmed in the remote index. */
    indexed: boolean;
    /** Reason it could not be confirmed. */
    error?: string;
    /** If the remote Codex already has a conversation with the same ID in a different file, the path of that file. It will not be indexed even if retried. */
    existingPath?: string;
}

export interface CodexIndexResult {
    threads: CodexIndexedThread[];
}
