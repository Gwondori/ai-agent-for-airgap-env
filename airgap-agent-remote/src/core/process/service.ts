/**
 * Process list parsing. Converts /proc and ps output into ProcessEntry.
 */

import type { ProcessEntry } from './model';

/** Argument separator in /proc/<pid>/cmdline. */
const COMMAND_LINE_SEPARATOR = '\0';
/** One line of `ps -o pid=,ppid=,pgid=,stat=,args=`. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/;
/** Exited process states. Z is exited but not yet reaped by the parent, X is dead. */
const ZOMBIE_STATE = 'Z';
const DEAD_STATE = 'X';

/** Converts a pid string (such as file content) to a number. Surrounding whitespace is ignored. Returns undefined if it is not a positive integer. */
export function parsePid(text: string | undefined): number | undefined {
    const trimmed = text?.trim();
    if (trimmed === undefined || !/^\d+$/.test(trimmed)) {
        return undefined;
    }
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** Converts the content of /proc/<pid>/cmdline to an argument list. */
export function parseCommandLine(raw: string): string[] {
    return raw.split(COMMAND_LINE_SEPARATOR).filter((arg, index, all) => arg !== '' || index < all.length - 1);
}

/**
 * Reads the state, parent pid and process group ID from the content of /proc/<pid>/stat. Returns undefined if the format differs.
 * Even if the process name contains spaces or parentheses, reading starts after the last `)`. The fields after it are the state, parent pid and group ID in that order.
 */
export function parseProcStat(stat: string): { state: string; parentPid: number; groupId: number } | undefined {
    const end = stat.lastIndexOf(')');
    if (end < 0) {
        return undefined;
    }
    const fields = stat.slice(end + 1).trim().split(/\s+/);
    const state = fields[0];
    // Some processes, such as kernel threads or WSL init, have a parent pid or group ID of 0.
    const parentPid = fields[1] === '0' ? 0 : parsePid(fields[1]);
    const groupId = fields[2] === '0' ? 0 : parsePid(fields[2]);
    return !state || parentPid === undefined || groupId === undefined ? undefined : { state, parentPid, groupId };
}

/** Reads one line of `ps -o pid=,ppid=,pgid=,stat=,args=` output. Arguments are split by whitespace. Returns undefined if the format differs. */
export function parsePsLine(line: string): ProcessEntry | undefined {
    const match = PS_LINE.exec(line);
    if (!match) {
        return undefined;
    }
    const pid = parsePid(match[1]);
    if (pid === undefined) {
        return undefined;
    }
    return { pid, parentPid: Number(match[2]), groupId: Number(match[3]), state: match[4].charAt(0), args: match[5].trim().split(/\s+/).filter((arg) => arg !== '') };
}

/** Whether the process is running. Exited but unreaped processes (Z) and dead processes (X) are not running. */
export function isRunningState(state: string): boolean {
    return state !== ZOMBIE_STATE && state !== DEAD_STATE;
}
