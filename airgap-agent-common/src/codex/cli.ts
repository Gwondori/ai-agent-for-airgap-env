/*
 * 공식 Codex 확장의 CLI 위치 규칙. 로컬·원격 확장이 함께 쓴다. vscode 에 의존하지 않는 순수 함수만 둔다.
 */

import { posix } from 'node:path';

/** 공식 Codex 확장 ID. */
export const CODEX_EXTENSION_ID = 'openai.chatgpt';
/** 공식 Codex 확장의 설정 이름. 사용자가 CLI 를 직접 지정하면(`chatgpt.cliExecutable`) 확장은 그 CLI 를 실행한다. */
export const CODEX_CONFIG_SECTION = 'chatgpt';
export const CLI_EXECUTABLE_KEY = 'cliExecutable';

/** 공식 확장이 번들 CLI 폴더 이름에 쓰는 OS·CPU 이름(확장 코드 확인). */
const CLI_OS: Record<string, string> = { aix: 'linux', android: 'linux', cygwin: 'linux', darwin: 'macos', freebsd: 'linux', haiku: 'linux', linux: 'linux', netbsd: 'linux', openbsd: 'linux', sunos: 'linux', win32: 'windows' };
const CLI_ARCH: Record<string, string> = { arm64: 'aarch64', x64: 'x86_64' };
const CLI_BIN_DIR = 'bin';
const CLI_NAME = 'codex';
const WINDOWS_EXECUTABLE_SUFFIX = '.exe';

/** 공식 확장 폴더 안의 CLI 상대경로(`bin/<os>-<arch>/codex`). 지원하지 않는 아키텍처면 undefined. */
export function cliRelativePath(platform: string, arch: string): string | undefined {
    const os = CLI_OS[platform];
    const cpu = CLI_ARCH[arch];
    if (!os || !cpu) {
        return undefined;
    }
    const name = platform === 'win32' ? `${CLI_NAME}${WINDOWS_EXECUTABLE_SUFFIX}` : CLI_NAME;
    return posix.join(CLI_BIN_DIR, `${os}-${cpu}`, name);
}
