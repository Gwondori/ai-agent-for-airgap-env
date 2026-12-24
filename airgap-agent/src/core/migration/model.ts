/**
 * Shared data types for conversation history moves. Used by both the Claude Code and Codex moves. Does not depend on the vscode API.
 */

/** One file to move and its state just before reading. It is checked again just before deletion, and a file that changed in between is not deleted. */
export interface MigrationFile {
    /** Relative path from the group's base folder. The separator is `/`. */
    relativePath: string;
    size: number;
    mtimeMs: number;
}

/**
 * Move result of one file.
 * - moved: uploaded, read back, and confirmed identical.
 * - present: the remote host already has the same content (an earlier move stopped midway).
 * - conflict: the remote host has a file of the same name with different content. Not overwritten; kept on the local machine.
 * - changed: the local file changed after reading. Not deleted; kept on the local machine.
 * - failed: could not upload or verify. Not deleted.
 */
export type FileOutcome = 'moved' | 'present' | 'conflict' | 'changed' | 'failed';

/** Summary of move results. */
export interface MigrationResult {
    /** Number of files moved to the remote host and deleted locally (including present). */
    moved: number;
    /** Files kept on the local machine because their content differs from the remote host (conflict, changed). */
    kept: string[];
    /** Failed files. A retry continues the move. */
    failed: string[];
}

/** Move progress. */
export interface MigrationProgress {
    doneBytes: number;
    totalBytes: number;
}

/** Completion record of finished moves. Keeps groups that contain only files left on the local machine from being treated as pending tasks again. */
export interface FinishedMigration {
    /** Group ID. For Claude Code, the local conversation history folder path. */
    id: string;
    finishedAt: number;
    /** Relative paths of files left on the local machine. */
    kept: string[];
}

/** Options for moving one group. */
export interface MoveOptions {
    /**
     * Backup folder (absolute path on the local machine). If set, verified local copies are copied under this folder before being deleted.
     * Copies go to `<backup folder>/<host>/<remote path>/<claude|codex>/<original relative path>`. If unset, no backup is made.
     */
    backupRoot?: string;
}

/** Per-agent folder name under the backup folder. */
export type BackupAgent = 'claude' | 'codex';
