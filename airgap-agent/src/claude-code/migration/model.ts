/**
 * Domain data types for Claude Code conversation history migration. Does not depend on the vscode API.
 *
 * Used to move conversation history that piled up locally under the old approach (local CLI + shadow folder) to the location read by the CLI running on the remote host.
 * Shared types such as per-file results and progress are in core/migration.
 */

import type { ClaudeRetention } from 'airgap-agent-common/claude-code';

import type { MigrationFile } from '../../core/migration/model';
import type { LegacySession } from '../../legacy/model';

/** One old conversation history folder left on the local machine. */
export interface LocalConversations {
    /** Absolute path of the local conversation history folder. Also used as the group identifier. */
    localDir: string;
    /** Old shadow name (hash of the remote host and remote path). Read from the end of the folder name. */
    shadowKey: string;
    /** Old session info. undefined if unknown because the old extension storage was already deleted; it is then found by hash in the window that opened that remote folder. */
    session: LegacySession | undefined;
    /** File list sorted by relative path. */
    files: MigrationFile[];
    /** Number of conversations. The count of `<session id>.jsonl` files directly under the folder. */
    conversationCount: number;
    totalBytes: number;
    /** Modification time of the most recently changed file. 0 if there are no files. */
    lastModifiedMs: number;
}

/** Remote target location of the move. Built from values reported by the remote extension. */
export interface MigrationTarget {
    /** POSIX absolute path of the remote conversation history folder. */
    remoteDir: string;
    /** Working folder path the remote CLI will record. The project path resolved to its real path on the remote host. */
    remoteCwd: string;
}

/** Result of comparing the conversations to move with the remote CLI retention period. */
export interface RetentionCheck {
    retention: ClaudeRetention;
    /** Number of conversations not used for longer than the retention period, which the remote CLI deletes the next time it starts. */
    expired: number;
    /** Number of conversations to move. */
    total: number;
}
