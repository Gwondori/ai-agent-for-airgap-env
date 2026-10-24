/**
 * 설치·초기 설정 로직. 순수 함수로만 구성하여 vscode 와 파일시스템 없이 테스트한다.
 *
 * airlock.vsix 에는 airlock-wrapper 실행 파일과 airlock-remote.vsix 가 함께 들어 있다.
 * 로컬 창에서는 wrapper 를 고정 위치에 배치하고 공식 확장 설정이 그 wrapper 를 가리키게 하며,
 * airlock 창에서는 원격에 airlock-remote 가 없거나 오래되었으면 설치한다.
 */

import { posix, win32 } from 'node:path';

import type { EnvironmentVariable } from '../claude-code/selfcheck/model';
import type { WrapperDecision } from './model';

/** wrapper 실행 파일 이름(확장자 제외). */
export const WRAPPER_STEM = 'airlock-wrapper';
/** wrapper 가 실행할 CLI 를 지정하는 환경변수. airlock-wrapper 의 CLI_PATH_ENV 와 같다. */
export const CLI_PATH_ENV = 'AIRLOCK_CLI_PATH';
/** wrapper 로그 디렉터리 환경변수. airlock-wrapper 의 LOG_DIR_ENV 와 같다. */
export const LOG_DIR_ENV = 'AIRLOCK_LOG_DIR';

const WINDOWS_PLATFORM = 'win32';
const MACOS_PLATFORM = 'darwin';
const WINDOWS_EXE_SUFFIX = '.exe';
/** 사용자 로컬 데이터 디렉터리 아래 airlock 디렉터리 이름. airlock-wrapper 의 로그 위치(<로컬 데이터>/airlock/logs)와 같은 루트다. */
const APP_DIR_NAME = 'airlock';
const LOCAL_APP_DATA_ENV = 'LOCALAPPDATA';
const XDG_DATA_HOME_ENV = 'XDG_DATA_HOME';
const WINDOWS_LOCAL_DATA_DIRS: readonly string[] = ['AppData', 'Local'];
const MACOS_LOCAL_DATA_DIRS: readonly string[] = ['Library', 'Application Support'];
const LINUX_LOCAL_DATA_DIRS: readonly string[] = ['.local', 'share'];
const CLI_STEM = 'claude';
const VERSION_SEPARATOR = '.';

/**
 * 사용자 로컬 데이터 디렉터리. airlock-wrapper 가 쓰는 dirs::data_local_dir() 와 같은 규칙이다.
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
 * wrapper 를 둘 기준 디렉터리. airlock.storageRoot 가 있으면 그 경로, 없으면 사용자 로컬 데이터 디렉터리 아래 airlock 이다.
 * 확장 저장소(globalStorage)는 확장을 제거할 때 VS Code 가 지우므로 쓰지 않는다. 지워지면 claudeProcessWrapper 가 없는 파일을
 * 가리켜 모든 창에서 Claude Code 가 시작되지 않는다 (VS Code 1.142.0 확인). 이 위치의 wrapper 는 airlock 을 제거해도 남고,
 * airlock 과 무관한 세션은 그대로 통과시키므로 Claude Code 는 계속 동작한다.
 */
export function wrapperBaseDir(storageRootOverride: string | undefined, platform: string, env: NodeJS.ProcessEnv, home: string): string {
    if (storageRootOverride !== undefined) {
        return storageRootOverride;
    }
    const pathApi = platform === WINDOWS_PLATFORM ? win32 : posix;
    return pathApi.join(localDataDir(platform, env, home), APP_DIR_NAME);
}

/** 플랫폼별 wrapper 실행 파일 이름. */
export function wrapperFileName(platform: string): string {
    return platform === WINDOWS_PLATFORM ? `${WRAPPER_STEM}${WINDOWS_EXE_SUFFIX}` : WRAPPER_STEM;
}

function fileStem(path: string, windows: boolean): string {
    const pathApi = windows ? win32 : posix;
    return pathApi.basename(path, pathApi.extname(path)).toLowerCase();
}

function samePath(left: string, right: string, windows: boolean): boolean {
    if (!windows) {
        return posix.normalize(left) === posix.normalize(right);
    }
    return win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase();
}

/**
 * 현재 claudeProcessWrapper 설정을 보고 할 일을 정한다.
 * - 비어 있으면 airlock wrapper 로 지정한다.
 * - 이미 같은 경로면 그대로 둔다.
 * - Claude CLI 를 직접 가리키면 airlock wrapper 로 바꾸고 그 CLI 는 AIRLOCK_CLI_PATH 로 옮긴다.
 * - 다른 위치의 airlock wrapper 면 고정 위치로 바꾼다.
 * - 그 외의 사용자 wrapper 는 덮어쓰기 전에 묻는다.
 */
export function decideWrapperSetting(current: string | undefined, target: string, windows: boolean): WrapperDecision {
    const value = current?.trim() ?? '';
    if (value === '') {
        return { action: 'set' };
    }
    if (samePath(value, target, windows)) {
        return { action: 'keep' };
    }
    const stem = fileStem(value, windows);
    if (stem === CLI_STEM) {
        return { action: 'set', migrateCliPath: value };
    }
    if (stem === WRAPPER_STEM) {
        return { action: 'set' };
    }
    return { action: 'ask' };
}

/** 환경변수 목록에 없는 이름만 덧붙인다. 사용자가 이미 지정한 값은 바꾸지 않는다. */
export function mergeEnvironmentVariables(existing: readonly EnvironmentVariable[], additions: readonly EnvironmentVariable[]): { variables: EnvironmentVariable[]; changed: boolean } {
    const names = new Set(existing.map((variable) => variable.name));
    const added = additions.filter((variable) => !names.has(variable.name));
    return { variables: [...existing, ...added], changed: added.length > 0 };
}

/** 점으로 구분한 숫자 버전을 비교한다. a 가 작으면 음수, 같으면 0, 크면 양수. 숫자가 아닌 부분은 0 으로 본다. */
export function compareVersions(a: string, b: string): number {
    const left = a.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    const right = b.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/** 원격의 airlock-remote 를 설치하거나 업데이트해야 하는지 확인한다. 설치되지 않았으면 installed 는 undefined. */
export function needsRemoteInstall(installed: string | undefined, bundled: string): boolean {
    return installed === undefined || compareVersions(installed, bundled) < 0;
}
