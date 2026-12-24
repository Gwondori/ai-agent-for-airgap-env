/**
 * Cleanup logic for old Airlock leftovers on the remote host. Built only from pure functions so it can be tested without processes or a file system.
 *
 * The old remote extension started exec-server from `~/.airlock/codex/<extension version>/<platform>/codex` and wrote its pid to `run/<extension host pid>.pid`.
 * exec-server is a child of the extension host, so when the extension host ends, its parent changes to init (1) and it stays alive (verified on a real remote host).
 * An exec-server whose owner is alive is in use by another window or machine, so it is not cleaned up.
 */

import { posix } from 'node:path';

import { parsePid } from '../core/process/service';

/** Old Airlock directory under the remote home, the Codex directory inside it, and the exec-server pid file directory. */
const AIRLOCK_DIR = '.airlock';
const CODEX_DIR = 'codex';
const RUN_DIR = 'run';
const PID_FILE_EXTENSION = '.pid';
const EXEC_SERVER_ARGUMENT = 'exec-server';
/** pid of init, which adopts orphaned processes. */
const INIT_PID = 1;
/** Error codes of a delete refused because of file permissions or ownership. */
const PERMISSION_ERROR_CODES: readonly string[] = ['EACCES', 'EPERM'];

/** Old Airlock directory (`~/.airlock`). Removed after the Codex directory is removed if it is empty. */
export function legacyAirlockDir(home: string): string {
    return posix.join(home, AIRLOCK_DIR);
}

/** Old Codex directory (`~/.airlock/codex`). This is the cleanup target. */
export function legacyCodexDir(home: string): string {
    return posix.join(legacyAirlockDir(home), CODEX_DIR);
}

/** exec-server pid file directory. */
export function legacyRunDir(home: string): string {
    return posix.join(legacyCodexDir(home), RUN_DIR);
}

/** Extracts the owner (extension host) pid from a pid file name. undefined if the format differs. */
export function ownerPidOf(fileName: string): number | undefined {
    return fileName.endsWith(PID_FILE_EXTENSION) ? parsePid(fileName.slice(0, -PID_FILE_EXTENSION.length)) : undefined;
}

/** Whether the executable is an exec-server inside the old Codex directory. Used so that a process is left alone when its pid was reused by another process. */
export function isLegacyExecServer(args: readonly string[], codexDir: string): boolean {
    const executable = args[0];
    return executable !== undefined && executable.startsWith(`${codexDir}/`) && args.includes(EXEC_SERVER_ARGUMENT);
}

/** State of one exec-server. `inUse`: the owner is alive, `orphaned`: left without an owner. */
export type ServerState = 'inUse' | 'orphaned';

/**
 * Decides whether the owner of an exec-server is alive.
 * It checks the owner pid of the pid file first, and uses the parent pid if there is no pid file (if the parent is init, the owner has ended).
 */
export function classifyServer(fileOwnerPid: number | undefined, fileOwnerAlive: boolean, parentPid: number | undefined): ServerState {
    if (fileOwnerPid !== undefined) {
        return fileOwnerAlive ? 'inUse' : 'orphaned';
    }
    return parentPid === INIT_PID ? 'orphaned' : 'inUse';
}

/**
 * Reason shown on the setup page when the old Codex directory could not be deleted.
 * A permission error gets a plain explanation: the files are no longer used, so leaving them is harmless.
 */
export function deleteFailureReason(dir: string, code: string | undefined, message: string): string {
    if (code !== undefined && PERMISSION_ERROR_CODES.includes(code)) {
        return `Some files in ${dir} could not be deleted because of their permissions. Nothing uses them any more, so you can leave them, or delete the folder yourself and click Try Again.`;
    }
    return `Could not delete ${dir}: ${message}`;
}
