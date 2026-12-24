/**
 * Remote Codex I/O. Checks the Codex home through the login shell. Running app-server uses the shared `airgap-agent-common/codex-app-server`.
 */

import { execFile } from 'node:child_process';

import { homeProbeCommand, parseHomeProbe } from './service';
import type { ShellHomeProbe } from './service';

/** Timeout of the login shell check. Same as the official extension. */
const HOME_PROBE_TIMEOUT_MS = 3000;
const SHELL_LOGIN_ARGS = ['-l', '-i', '-c'];
const UTF8 = 'utf8';

/** Checks `CODEX_HOME` and `HOME` through the login shell. undefined on failure. */
export function probeShellHome(shell: string): Promise<ShellHomeProbe | undefined> {
    return new Promise((resolve) => {
        execFile(shell, [...SHELL_LOGIN_ARGS, homeProbeCommand()], { encoding: UTF8, env: process.env, timeout: HOME_PROBE_TIMEOUT_MS }, (err, stdout) => {
            resolve(err ? undefined : parseHomeProbe(stdout));
        });
    });
}
