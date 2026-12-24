/**
 * Domain data types for Codex conversation history migration. Does not depend on the vscode API.
 *
 * Used to move old Airlock conversations, which piled up in the local Codex home under the old approach (local CLI + remote exec-server), into the home of the Codex that runs on the remote host.
 * An old Airlock conversation is recognized by an `airlock-<shadow name>` remote environment in the world_state of the conversation file header.
 * Shared types such as per-file results and progress are in core/migration.
 */

import type { MigrationFile } from '../../core/migration/model';
import type { LegacySession } from '../../legacy/model';

/** Result of reading a conversation file header. */
export interface RolloutHeader {
    /** Conversation ID from session_meta. */
    threadId: string | undefined;
    /** Shadow name taken from the old Airlock remote environment in the first world_state. undefined if this is not an old Airlock conversation. */
    shadowKey: string | undefined;
    /** Reading reached the first world_state, or reading was stopped. */
    done: boolean;
}

/** One old Airlock Codex conversation left on the local machine. */
export interface CodexThread {
    threadId: string;
    /** Conversation file relative to the Codex home (`sessions/<year>/<month>/<day>/rollout-*.jsonl[.zst]` or `archived_sessions/...`). */
    file: MigrationFile;
    /** Conversation name set by the user. undefined if none. */
    name: string | undefined;
}

/** Group of Codex conversations from one remote folder (one shadow name). */
export interface CodexConversations {
    /** Group ID. Built from the local Codex home and the shadow name. */
    id: string;
    /** Absolute path of the local Codex home. */
    codexHome: string;
    /** Old shadow name (hash of the remote host and remote path). */
    shadowKey: string;
    /** Old session info. undefined if unknown; it is then found by hash in the window that opened that remote folder. */
    session: LegacySession | undefined;
    /** Conversations sorted by relative path. */
    threads: CodexThread[];
    totalBytes: number;
    /** Modification time of the most recently changed conversation file. */
    lastModifiedMs: number;
}

/** One official Codex extension found in the extensions install folder. */
export interface InstalledCodexExtension {
    /** Folder name inside the extensions install folder (`openai.chatgpt-<version>[-<platform>]`). */
    dirName: string;
    extensionPath: string;
    version: string;
}
