/**
 * 원격 Codex 입출력. 로그인 셸로 Codex 홈을 확인한다. app-server 실행은 공용 `airgap-agent-common/codex-app-server` 를 쓴다.
 */

import { execFile } from 'node:child_process';

import { homeProbeCommand, parseHomeProbe } from './service';
import type { ShellHomeProbe } from './service';

/** 로그인 셸 확인 제한 시간. 공식 확장과 같다. */
const HOME_PROBE_TIMEOUT_MS = 3000;
const SHELL_LOGIN_ARGS = ['-l', '-i', '-c'];
const UTF8 = 'utf8';

/** 로그인 셸로 CODEX_HOME 과 HOME 을 확인한다. 실패하면 undefined. */
export function probeShellHome(shell: string): Promise<ShellHomeProbe | undefined> {
    return new Promise((resolve) => {
        execFile(shell, [...SHELL_LOGIN_ARGS, homeProbeCommand()], { encoding: UTF8, env: process.env, timeout: HOME_PROBE_TIMEOUT_MS }, (err, stdout) => {
            resolve(err ? undefined : parseHomeProbe(stdout));
        });
    });
}
