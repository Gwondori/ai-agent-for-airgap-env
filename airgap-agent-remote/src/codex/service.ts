/**
 * 원격 Codex 위치 확인과 색인 갱신 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * Codex 홈은 원격에서 실행되는 공식 Codex 확장(openai.chatgpt 26.1215)과 같은 규칙으로 정한다.
 * 확장 호스트 환경의 CODEX_HOME → (원격 창이고 WSL 이 아니면) 로그인 셸의 CODEX_HOME·HOME → ~/.codex 순이다.
 * 원격은 Linux·macOS 만 대상으로 하므로 경로는 POSIX 로 다룬다.
 */

import { posix } from 'node:path';

import type { CodexIndexRequest, CodexIndexThread } from 'airgap-agent-common/codex';

/** Codex 홈을 바꾸는 환경변수. */
export const CODEX_HOME_ENV = 'CODEX_HOME';
/** 환경변수가 없을 때 쓰는 홈 아래 Codex 홈 이름. */
export const DEFAULT_CODEX_DIR_NAME = '.codex';
/** 원격 공식 Codex 확장 ID. */
export const CODEX_EXTENSION_ID = 'openai.chatgpt';
/** 공식 확장이 로그인 셸을 확인하지 않는 원격 종류. */
const LOCAL_LIKE_REMOTE = 'wsl';
/** 공식 확장이 로그인 셸 확인을 건너뛰는 셸(`-l -i -c` 와 printf 를 그대로 쓸 수 없는 셸). */
const UNSUPPORTED_SHELLS = ['csh', 'tcsh', 'fish', 'nu', 'xonsh', 'pwsh', 'powershell', 'cmd', 'cmd.exe', 'powershell.exe', 'pwsh.exe'];
/** 로그인 셸 출력에서 값을 찾는 표시. 공식 확장과 같은 값이다. */
export const HOME_PROBE_START = '__CODEX_VSCODE_REMOTE_CODEX_HOME_START__';
export const HOME_PROBE_END = '__CODEX_VSCODE_REMOTE_CODEX_HOME_END__';
/** Node 플랫폼·아키텍처 → 공식 확장의 CLI 디렉터리 이름(`bin/<os>-<arch>`). */
const CLI_OS: Record<string, string> = { aix: 'linux', android: 'linux', cygwin: 'linux', darwin: 'macos', freebsd: 'linux', haiku: 'linux', linux: 'linux', netbsd: 'linux', openbsd: 'linux', sunos: 'linux', win32: 'windows' };
const CLI_ARCH: Record<string, string> = { arm64: 'aarch64', x64: 'x86_64' };
const CLI_BIN_DIR = 'bin';
const CLI_NAME = 'codex';
const WINDOWS_EXECUTABLE_SUFFIX = '.exe';
/** 대화 파일을 두는 Codex 홈 안의 폴더. */
export const SESSION_DIRS = ['sessions', 'archived_sessions'];
const ROLLOUT_NAME = /^rollout-[^/]*\.jsonl(?:\.zst)?$/;
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPRESSED_SUFFIX = '.zst';
const PARENT_SEGMENT = '..';

/** 로그인 셸 확인 결과. */
export interface ShellHomeProbe {
    /** 셸의 CODEX_HOME. 없으면 빈 문자열. */
    codexHome: string;
    /** 셸의 HOME. */
    home: string;
}

/** 공식 확장처럼 로그인 셸로 Codex 홈을 확인해야 하는지. 환경변수가 있으면 확인하지 않는다. */
export function shouldProbeShell(envCodexHome: string | undefined, remoteName: string | undefined, shell: string | undefined): boolean {
    if ((envCodexHome ?? '').length > 0 || remoteName === undefined || remoteName === LOCAL_LIKE_REMOTE) {
        return false;
    }
    return !!shell && !UNSUPPORTED_SHELLS.includes(posix.basename(shell));
}

/** 로그인 셸에서 실행할 명령. 표시 사이에 CODEX_HOME 과 HOME 을 한 줄씩 찍는다. */
export function homeProbeCommand(): string {
    return ["printf '\\n%s\\n%s\\n%s\\n%s\\n'", shellQuote(HOME_PROBE_START), '"${CODEX_HOME:-}"', '"$HOME"', shellQuote(HOME_PROBE_END)].join(' ');
}

/** 로그인 셸 출력에서 값을 읽는다. 표시가 없거나 모양이 다르면 undefined. */
export function parseHomeProbe(stdout: string): ShellHomeProbe | undefined {
    const lines = stdout.split(/\r?\n/);
    const start = lines.lastIndexOf(HOME_PROBE_START);
    if (start === -1 || lines[start + 3] !== HOME_PROBE_END) {
        return undefined;
    }
    return { codexHome: lines[start + 1], home: lines[start + 2] };
}

/**
 * 셸의 HOME 이 확장 호스트의 홈과 다를 때 쓸 Codex 홈. 같으면 undefined(기본 위치).
 * 공식 확장과 같이, 실제 경로가 다르면 `<셸 HOME 실제 경로>/.codex`, 실제 경로를 못 구하면 `<셸 HOME>/.codex` 다.
 * realpath 는 실제 경로를 구하는 함수로, 실패하면 예외를 던진다.
 */
export function codexHomeFromShellHome(shellHome: string, hostHome: string, realpath: (value: string) => string): string | undefined {
    const parentInHost = hostHome.split('/').includes(PARENT_SEGMENT);
    if (!shellHome || (shellHome === hostHome && !parentInHost)) {
        return undefined;
    }
    let real: string;
    try {
        real = realpath(shellHome);
        if (shellHome !== hostHome && real !== realpath(hostHome)) {
            return posix.join(real, DEFAULT_CODEX_DIR_NAME);
        }
    } catch {
        return `${shellHome}/${DEFAULT_CODEX_DIR_NAME}`;
    }
    if (!parentInHost || posix.resolve(hostHome) === real) {
        return undefined;
    }
    return posix.join(real, DEFAULT_CODEX_DIR_NAME);
}

/**
 * 원격 Codex 홈. 환경변수가 있으면 그 값, 로그인 셸을 확인했으면 셸의 CODEX_HOME 이나 셸 HOME 으로 정한 값, 그 밖에는 ~/.codex 다.
 * 셸을 확인했는데 둘 다 없으면 공식 확장처럼 환경변수를 무시하고 기본 위치를 쓴다.
 */
export function resolveCodexHome(envCodexHome: string | undefined, probe: ShellHomeProbe | undefined, hostHome: string, realpath: (value: string) => string): string {
    if (envCodexHome) {
        return envCodexHome;
    }
    const fromShell = probe ? probe.codexHome || codexHomeFromShellHome(probe.home, hostHome, realpath) : undefined;
    return fromShell ?? posix.join(hostHome, DEFAULT_CODEX_DIR_NAME);
}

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

/** Codex 홈 기준 대화 파일 상대경로인지. sessions/·archived_sessions/ 아래의 rollout 파일만 받는다. */
export function isRolloutPath(relativePath: string): boolean {
    const segments = relativePath.split('/');
    return segments.length >= 2 && SESSION_DIRS.includes(segments[0]) && !segments.some((segment) => segment === '' || segment === '.' || segment === PARENT_SEGMENT) && ROLLOUT_NAME.test(segments[segments.length - 1]);
}

function isIndexThread(value: unknown): value is CodexIndexThread {
    const item = value as CodexIndexThread | null;
    return typeof item === 'object' && item !== null && typeof item.threadId === 'string' && THREAD_ID.test(item.threadId) && typeof item.relativePath === 'string' && isRolloutPath(item.relativePath) && Number.isFinite(item.mtimeMs) && (item.name === undefined || typeof item.name === 'string');
}

/** 색인 갱신 요청을 검증한다. 형식이 다른 항목이 하나라도 있으면 undefined. */
export function parseIndexRequest(raw: unknown): CodexIndexRequest | undefined {
    const threads = (raw as { threads?: unknown } | null)?.threads;
    if (!Array.isArray(threads) || !threads.every(isIndexThread)) {
        return undefined;
    }
    return { threads: threads.map((thread) => ({ threadId: thread.threadId, relativePath: thread.relativePath, mtimeMs: thread.mtimeMs, ...(thread.name ? { name: thread.name } : {}) })) };
}

/** 대화 파일의 원격 절대경로. */
export function rolloutPath(codexHome: string, relativePath: string): string {
    return posix.join(codexHome, ...relativePath.split('/'));
}

/**
 * Codex 가 읽은 대화 파일이 옮긴 파일인지. 색인에는 압축 파일도 `.jsonl` 로 기록되고, Codex 홈이 링크면 앞부분이 다를 수 있어
 * `.zst` 를 뗀 뒤 상대경로로 끝나는지 본다.
 */
export function isSameRollout(readPath: string | undefined, relativePath: string): boolean {
    if (!readPath) {
        return false;
    }
    return withoutCompression(readPath.replace(/\\/g, '/')).endsWith(`/${withoutCompression(relativePath)}`);
}

/** 원하는 만큼씩 나눈다. thread/list 의 includedThreadIds 는 한 번에 100개까지다. */
export function chunk<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let at = 0; at < items.length; at += size) {
        chunks.push(items.slice(at, at + size));
    }
    return chunks;
}

function withoutCompression(value: string): string {
    return value.endsWith(COMPRESSED_SUFFIX) ? value.slice(0, -COMPRESSED_SUFFIX.length) : value;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}
