/**
 * Process list model of the remote host.
 */

/** One row of the process list. */
export interface ProcessEntry {
    pid: number;
    parentPid: number;
    /** Process group ID. */
    groupId: number;
    /** One-letter state (R: running, S: sleeping, Z: exited but not reaped, etc.). When read with ps, the first letter of the stat column. */
    state: string;
    /** Command line arguments. When read with ps, an approximation split by whitespace. */
    args: string[];
}
