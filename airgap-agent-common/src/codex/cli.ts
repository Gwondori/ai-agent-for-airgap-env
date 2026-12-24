/*
 * Location rules for the CLI of the official Codex extension. Shared by the local and remote extensions. Contains only pure functions that do not depend on vscode.
 */

import { posix } from 'node:path';

/** Official Codex extension ID. */
export const CODEX_EXTENSION_ID = 'openai.chatgpt';
/** Setting name of the official Codex extension. If the user sets the CLI directly (`chatgpt.cliExecutable`), the extension runs that CLI. */
export const CODEX_CONFIG_SECTION = 'chatgpt';
export const CLI_EXECUTABLE_KEY = 'cliExecutable';

/** OS and CPU names the official extension uses for the bundled CLI folder name (verified from the extension code). */
const CLI_OS: Record<string, string> = { aix: 'linux', android: 'linux', cygwin: 'linux', darwin: 'macos', freebsd: 'linux', haiku: 'linux', linux: 'linux', netbsd: 'linux', openbsd: 'linux', sunos: 'linux', win32: 'windows' };
const CLI_ARCH: Record<string, string> = { arm64: 'aarch64', x64: 'x86_64' };
const CLI_BIN_DIR = 'bin';
const CLI_NAME = 'codex';
const WINDOWS_EXECUTABLE_SUFFIX = '.exe';

/** CLI path relative to the official extension folder (`bin/<os>-<arch>/codex`). undefined for an unsupported architecture. */
export function cliRelativePath(platform: string, arch: string): string | undefined {
    const os = CLI_OS[platform];
    const cpu = CLI_ARCH[arch];
    if (!os || !cpu) {
        return undefined;
    }
    const name = platform === 'win32' ? `${CLI_NAME}${WINDOWS_EXECUTABLE_SUFFIX}` : CLI_NAME;
    return posix.join(CLI_BIN_DIR, `${os}-${cpu}`, name);
}
