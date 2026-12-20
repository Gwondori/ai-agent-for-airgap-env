/**
 * 옛 Airlock 감지·정리 로직. 순수 함수로만 구성하여 vscode 와 파일시스템 없이 테스트한다.
 *
 * 옛 Airlock 이 남기는 것:
 * - 확장 `local.airlock`(로컬)과 `local.airlock-remote`(원격). 옛 확장은 창이 열릴 때마다 아래 설정을 다시 맞추고 원격 창을 옛 방식으로 바꾼다.
 * - 공식 확장 사용자 설정: claudeCode.claudeProcessWrapper → airlock-wrapper, chatgpt.cliExecutable → airlock-codex-wrapper,
 *   claudeCode.environmentVariables 의 AIRLOCK_* 항목. 로컬 경로라 원격에서 실행되는 공식 확장이 시작에 실패한다 (원격 로그 확인).
 * - wrapper 실행 파일과 로그: `<로컬 데이터>/airlock/{bin,logs}` 또는 `<airlock.storageRoot>/{bin,logs}`.
 * - 저장소 `globalStorage/local.airlock/`: shadow 폴더와 세션 메타데이터. 옛 확장을 제거하면 VS Code 가 지운다.
 */

import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';

import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';

import { REMOTE_SCHEME } from '../core/remote';
import type { RemoteFolder } from '../core/remote';

import type { AgentSettings, EnvironmentVariable, ExtensionEntry, LegacyExtension, LegacySession, SettingsCleanup } from './model';

/** 옛 확장 이름(publisher 제외). publisher 를 바꿔 설치한 경우(예: 실험용 publisher)도 찾도록 이름으로 찾는다. */
export const LEGACY_EXTENSION_NAME = 'airlock';
/** 옛 확장의 기본 ID. 옛 확장이 이미 제거되어 목록에 없을 때 저장소 위치를 알아내는 데 쓴다. */
export const LEGACY_DEFAULT_EXTENSION_ID = 'local.airlock';
/** 옛 Claude Code wrapper 실행 파일 이름(확장자 제외). */
export const LEGACY_CLAUDE_WRAPPER_STEM = 'airlock-wrapper';
/** 옛 Codex wrapper 실행 파일 이름(확장자 제외). */
export const LEGACY_CODEX_WRAPPER_STEM = 'airlock-codex-wrapper';
/** 옛 wrapper 만 읽던 claudeCode.environmentVariables 항목. */
export const LEGACY_ENVIRONMENT_NAMES: readonly string[] = ['AIRLOCK_CLI_PATH', 'AIRLOCK_LOG_DIR', 'AIRLOCK_LOG_LEVEL'];

/** 이름만 같은 다른 확장을 옛 확장으로 오인하지 않도록 확인하는 옛 확장의 명령. */
const LEGACY_SIGNATURE_COMMAND = 'airlock.attach';
/** 옛 wrapper 가 실행할 사용자 CLI 를 받던 환경변수. */
const LEGACY_CLI_PATH_ENV = 'AIRLOCK_CLI_PATH';
/** 옛 Codex wrapper 설정 파일 확장자. 실행 파일 옆 `<stem>.json` 이다. */
const LEGACY_CODEX_CONFIG_EXTENSION = '.json';
/** 사용자 로컬 데이터 디렉터리 아래 옛 wrapper 디렉터리 이름. */
const LEGACY_APP_DIR = 'airlock';
/** wrapper 기준 디렉터리 아래 옛 Airlock 이 만든 디렉터리. */
const LEGACY_WRAPPER_SUBDIRS: readonly string[] = ['bin', 'logs'];
const LEGACY_SHADOWS_DIR = 'shadows';
const LEGACY_METADATA_EXTENSION = '.json';
const LEGACY_SHADOW_HASH_ALGORITHM = 'sha256';
const LEGACY_SHADOW_NAME_LENGTH = 16;
const WINDOWS_PLATFORM = 'win32';
const MACOS_PLATFORM = 'darwin';
const WINDOWS_EXE_SUFFIX = '.exe';
const LOCAL_APP_DATA_ENV = 'LOCALAPPDATA';
const XDG_DATA_HOME_ENV = 'XDG_DATA_HOME';
const WINDOWS_LOCAL_DATA_DIRS: readonly string[] = ['AppData', 'Local'];
const MACOS_LOCAL_DATA_DIRS: readonly string[] = ['Library', 'Application Support'];
const LINUX_LOCAL_DATA_DIRS: readonly string[] = ['.local', 'share'];

/** 설치된 확장 중 옛 Airlock 을 찾는다. 이름이 같고 옛 확장의 명령을 선언한 확장만 고른다. */
export function findLegacyExtensions(extensions: readonly ExtensionEntry[]): LegacyExtension[] {
    return extensions
        .filter((extension) => extension.packageJSON.name === LEGACY_EXTENSION_NAME && declaresCommand(extension.packageJSON.contributes, LEGACY_SIGNATURE_COMMAND))
        .map((extension) => ({ id: extension.id, version: typeof extension.packageJSON.version === 'string' ? extension.packageJSON.version : '' }));
}

function declaresCommand(contributes: unknown, command: string): boolean {
    const commands = (contributes as { commands?: unknown } | undefined)?.commands;
    return Array.isArray(commands) && commands.some((entry) => (entry as { command?: unknown } | null)?.command === command);
}

/** 설정 값이 옛 wrapper 실행 파일(이름이 stem, Windows 는 .exe 와 대소문자 무시)을 가리키는지 확인한다. */
export function isLegacyWrapper(value: string | undefined, stem: string, windows: boolean): boolean {
    const trimmed = value?.trim() ?? '';
    if (trimmed === '') {
        return false;
    }
    const pathApi = windows ? win32 : posix;
    const base = pathApi.basename(trimmed);
    if (!windows) {
        return base === stem;
    }
    const lower = base.toLowerCase();
    return lower === stem || lower === `${stem}${WINDOWS_EXE_SUFFIX}`;
}

/** claudeCode.environmentVariables 설정 값을 읽는다. 이름과 값이 문자열이 아닌 항목은 버린다. */
export function parseEnvironmentVariables(value: unknown): EnvironmentVariable[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is EnvironmentVariable => typeof item?.name === 'string' && item.name !== '' && typeof item?.value === 'string');
}

/**
 * 옛 Airlock 이 바꾼 공식 확장 설정을 정리할 계획을 세운다.
 * - wrapper 를 가리키는 claudeProcessWrapper, chatgpt.cliExecutable 은 지운다. 옛 Airlock 이 옮겨 둔 사용자 CLI 경로는
 *   되돌리지 않는다. 로컬 경로라 원격에서 실행되는 공식 확장이 시작에 실패하기 때문이다. 경로는 알리기 위해 모은다.
 * - claudeCode.environmentVariables 에서 옛 wrapper 전용 항목(AIRLOCK_*)을 뺀다. 다른 항목은 그대로 둔다.
 * codexCliPath 는 옛 Codex wrapper 설정 파일의 cliPath 값이다.
 */
export function planSettingsCleanup(settings: AgentSettings, codexCliPath: string | undefined, windows: boolean): SettingsCleanup {
    const clearClaudeWrapper = isLegacyWrapper(settings.claudeWrapper, LEGACY_CLAUDE_WRAPPER_STEM, windows);
    const clearCodexExecutable = isLegacyWrapper(settings.codexExecutable, LEGACY_CODEX_WRAPPER_STEM, windows);
    const kept = settings.claudeEnvironment.filter((variable) => !LEGACY_ENVIRONMENT_NAMES.includes(variable.name));
    const claudeEnvironment = kept.length !== settings.claudeEnvironment.length ? kept : undefined;
    const previousCliPaths: string[] = [];
    const claudeCliPath = settings.claudeEnvironment.find((variable) => variable.name === LEGACY_CLI_PATH_ENV)?.value.trim();
    if (claudeCliPath) {
        previousCliPaths.push(claudeCliPath);
    }
    if (clearCodexExecutable && codexCliPath?.trim()) {
        previousCliPaths.push(codexCliPath.trim());
    }
    return { clearClaudeWrapper, claudeEnvironment, clearCodexExecutable, previousCliPaths };
}

/** 정리할 설정이 있는지 확인한다. */
export function needsSettingsCleanup(plan: SettingsCleanup): boolean {
    return plan.clearClaudeWrapper || plan.clearCodexExecutable || plan.claudeEnvironment !== undefined;
}

/** 옛 Codex wrapper 설정 파일 경로. 실행 파일 옆 `airlock-codex-wrapper.json` 이다. */
export function legacyCodexConfigPath(executable: string, windows: boolean): string {
    const pathApi = windows ? win32 : posix;
    return pathApi.join(pathApi.dirname(executable.trim()), `${LEGACY_CODEX_WRAPPER_STEM}${LEGACY_CODEX_CONFIG_EXTENSION}`);
}

/** 옛 Codex wrapper 설정 파일 내용에서 cliPath 를 꺼낸다. 없거나 형식이 다르면 undefined. */
export function parseLegacyCodexCliPath(raw: unknown): string | undefined {
    const cliPath = (raw as { cliPath?: unknown } | null)?.cliPath;
    return typeof cliPath === 'string' && cliPath.trim() !== '' ? cliPath : undefined;
}

/**
 * 사용자 로컬 데이터 디렉터리. 옛 wrapper 가 쓰던 dirs::data_local_dir() 와 같은 규칙이다.
 * Windows 는 %LOCALAPPDATA%, macOS 는 ~/Library/Application Support, 그 외는 $XDG_DATA_HOME 또는 ~/.local/share.
 */
export function localDataDir(platform: string, env: NodeJS.ProcessEnv, home: string): string {
    if (platform === WINDOWS_PLATFORM) {
        const localAppData = env[LOCAL_APP_DATA_ENV]?.trim();
        return localAppData ? localAppData : win32.join(home, ...WINDOWS_LOCAL_DATA_DIRS);
    }
    if (platform === MACOS_PLATFORM) {
        return posix.join(home, ...MACOS_LOCAL_DATA_DIRS);
    }
    const xdg = env[XDG_DATA_HOME_ENV]?.trim();
    return xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, ...LINUX_LOCAL_DATA_DIRS);
}

/**
 * 옛 Airlock 이 wrapper 실행 파일과 로그를 둔 디렉터리. airlock.storageRoot 를 지정했으면 그 아래, 아니면 로컬 데이터 아래 airlock 이다.
 * 이 위치는 같은 PC 의 다른 VS Code 설치(포터블, 테스트 인스턴스 등)도 함께 쓸 수 있다.
 */
export function legacyWrapperDirs(storageRootOverride: string | undefined, platform: string, env: NodeJS.ProcessEnv, home: string): string[] {
    const pathApi = platform === WINDOWS_PLATFORM ? win32 : posix;
    const base = storageRootOverride ?? pathApi.join(localDataDir(platform, env, home), LEGACY_APP_DIR);
    return LEGACY_WRAPPER_SUBDIRS.map((dir) => pathApi.join(base, dir));
}

/**
 * 옛 Airlock 저장소 후보. airlock.storageRoot 를 지정했으면 그 경로가 먼저이고, 그다음은 확장 저장소 상위 폴더 아래 옛 확장 ID 폴더다.
 * VS Code 는 확장 저장소 폴더 이름에 소문자 확장 ID 를 쓴다 (`globalStorage/local.airlock` 확인).
 */
export function legacyStorageRoots(globalStorageParent: string, storageRootOverride: string | undefined, extensionIds: readonly string[], windows: boolean): string[] {
    const pathApi = windows ? win32 : posix;
    const ids = [...new Set([LEGACY_DEFAULT_EXTENSION_ID, ...extensionIds].map((id) => id.toLowerCase()))];
    const roots = [...(storageRootOverride !== undefined ? [storageRootOverride] : []), ...ids.map((id) => pathApi.join(globalStorageParent, id))];
    return [...new Set(roots)];
}

/** 옛 저장소 안의 shadow 폴더들이 있는 디렉터리. */
export function legacyShadowsDir(storageRoot: string, windows: boolean): string {
    return (windows ? win32 : posix).join(storageRoot, LEGACY_SHADOWS_DIR);
}

/** 원격 호스트와 원격 경로로 옛 shadow 디렉터리 이름을 계산한다. 옛 저장소가 지워져도 대화 기록 폴더를 찾을 수 있다. */
export function legacyShadowDirName(remoteAuthority: string, remotePath: string): string {
    return createHash(LEGACY_SHADOW_HASH_ALGORITHM).update(`${remoteAuthority}\n${remotePath}`).digest('hex').slice(0, LEGACY_SHADOW_NAME_LENGTH);
}

/** 옛 shadow 디렉터리 경로. 옛 Airlock 창에서 로컬 CLI 의 작업 폴더였다. */
export function legacyShadowPath(storageRoot: string, remoteAuthority: string, remotePath: string, windows: boolean): string {
    return (windows ? win32 : posix).join(legacyShadowsDir(storageRoot, windows), legacyShadowDirName(remoteAuthority, remotePath));
}

/** shadows 폴더 목록에서 옛 세션 메타데이터가 있는 shadow 디렉터리 이름을 고른다. 같은 폴더의 `.mcp.json` 등은 다른 파일이다. */
export function legacySessionDirNames(fileNames: string[]): string[] {
    return fileNames
        .filter((name) => name.endsWith(LEGACY_METADATA_EXTENSION))
        .map((name) => name.slice(0, -LEGACY_METADATA_EXTENSION.length))
        .filter((stem) => stem.length > 0 && !stem.includes('.'))
        .sort();
}

/** 옛 세션 메타데이터 파일 이름. */
export function legacySessionFileName(dirName: string): string {
    return `${dirName}${LEGACY_METADATA_EXTENSION}`;
}

/** 옛 세션 메타데이터를 읽는다. 형식이 맞지 않으면 undefined 를 반환한다. */
export function parseLegacySession(dirName: string, text: string): LegacySession | undefined {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const { shadowPath, remoteAuthority, remotePath } = value as Record<string, unknown>;
    if (!isNonEmptyString(shadowPath) || !isNonEmptyString(remoteAuthority) || !isNonEmptyString(remotePath)) {
        return undefined;
    }
    return { dirName, shadowPath, remoteAuthority, remotePath };
}

/** 저장해 둔 세션 목록에 새로 읽은 목록을 합친다. 같은 shadow 경로는 새로 읽은 값으로 바꾼다. 결과는 shadow 경로 순이다. */
export function mergeLegacySessions(saved: readonly LegacySession[], found: readonly LegacySession[]): LegacySession[] {
    const byPath = new Map<string, LegacySession>();
    for (const session of [...saved, ...found]) {
        byPath.set(session.shadowPath, session);
    }
    return [...byPath.values()].sort((a, b) => (a.shadowPath < b.shadowPath ? -1 : a.shadowPath > b.shadowPath ? 1 : 0));
}

/** 저장해 둔 세션 목록 파일 내용을 읽는다. 형식이 다른 항목은 버린다. */
export function parseLegacySessionList(text: string): LegacySession[] {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        return [];
    }
    const sessions = (value as { sessions?: unknown } | null)?.sessions;
    if (!Array.isArray(sessions)) {
        return [];
    }
    return sessions.flatMap((entry) => {
        const dirName = (entry as { dirName?: unknown } | null)?.dirName;
        const parsed = typeof dirName === 'string' ? parseLegacySession(dirName, JSON.stringify(entry)) : undefined;
        return parsed ? [parsed] : [];
    });
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

/** 워크스페이스 폴더에서 확인에 쓰는 부분. vscode.WorkspaceFolder.uri 와 같은 모양이다. */
export interface WorkspaceFolderInfo {
    scheme: string;
    authority: string;
    path: string;
    fsPath: string;
}

/** 옛 shadow 폴더 경로의 끝(`.../shadows/<16자리 16진수>`). */
const LEGACY_SHADOW_DIR = /[\\/]shadows[\\/][0-9a-f]{16}$/;
const LOCAL_SCHEME = 'file';

/**
 * 이 창이 옛 Airlock 워크스페이스(로컬 shadow 폴더 + 원격 폴더)면 원격 폴더를 반환한다. 아니면 undefined.
 * 옛 확장을 제거하면 워크스페이스 파일과 shadow 가 지워지고, 워크스페이스 설정이 공식 확장을 로컬에서 실행하게 하므로 원격 폴더로 다시 열어야 한다.
 */
export function legacyWorkspaceRemote(folders: readonly WorkspaceFolderInfo[]): RemoteFolder | undefined {
    const hasShadow = folders.some((folder) => folder.scheme === LOCAL_SCHEME && LEGACY_SHADOW_DIR.test(folder.fsPath));
    const remote = folders.find((folder) => folder.scheme === REMOTE_SCHEME);
    return hasShadow && remote ? { authority: remote.authority, path: remote.path } : undefined;
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 원격 확장의 옛 Airlock 원격 데이터 응답을 검증한다. 형식이 다르면 undefined. */
export function parseLegacyRemoteData(raw: unknown): LegacyRemoteData | undefined {
    const value = raw as Partial<LegacyRemoteData> | null;
    if (typeof value !== 'object' || value === null || typeof value.path !== 'string' || typeof value.exists !== 'boolean' || !isCount(value.bytes) || !isCount(value.inUse) || !isCount(value.orphaned)) {
        return undefined;
    }
    return { path: value.path, exists: value.exists, bytes: value.bytes, inUse: value.inUse, orphaned: value.orphaned };
}

/** 원격 확장의 옛 Airlock 원격 데이터 정리 응답을 검증한다. 형식이 다르면 undefined. */
export function parseLegacyRemoteCleanup(raw: unknown): LegacyRemoteCleanup | undefined {
    const value = raw as Partial<LegacyRemoteCleanup> | null;
    if (typeof value !== 'object' || value === null || typeof value.removed !== 'boolean' || !isCount(value.stopped)) {
        return undefined;
    }
    return typeof value.reason === 'string' ? { removed: value.removed, stopped: value.stopped, reason: value.reason } : { removed: value.removed, stopped: value.stopped };
}
