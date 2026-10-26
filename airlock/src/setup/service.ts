/**
 * 설치·초기 설정 로직. 순수 함수로만 구성하여 vscode 와 파일시스템 없이 테스트한다.
 *
 * airlock.vsix 에는 에이전트별 wrapper 실행 파일과 airlock-remote.vsix 가 함께 들어 있다.
 * 로컬 창에서는 wrapper 를 고정 위치에 배치하고 공식 확장 설정이 그 wrapper 를 가리키게 하며,
 * 원격 창에서는 설정이 가리키는 airlock wrapper 만 새 것으로 바꾸고,
 * airlock 창에서는 원격에 airlock-remote 가 없거나 오래되었으면 설치한다.
 * 에이전트별 설정 이름과 실행 파일 이름은 각 에이전트 폴더의 setup 도메인이 정한다.
 */

import { posix, win32 } from 'node:path';

import type { RemoteExtensionInfo, RemoteInventory } from 'airlock-common/remote';

import type { WrapperDecision, WrapperStems } from './model';

const WINDOWS_PLATFORM = 'win32';
const MACOS_PLATFORM = 'darwin';
const WINDOWS_EXE_SUFFIX = '.exe';
/** 사용자 로컬 데이터 디렉터리 아래 airlock 디렉터리 이름. wrapper 들의 로그 위치(<로컬 데이터>/airlock/logs)와 같은 루트다. */
const APP_DIR_NAME = 'airlock';
const LOCAL_APP_DATA_ENV = 'LOCALAPPDATA';
const XDG_DATA_HOME_ENV = 'XDG_DATA_HOME';
const WINDOWS_LOCAL_DATA_DIRS: readonly string[] = ['AppData', 'Local'];
const MACOS_LOCAL_DATA_DIRS: readonly string[] = ['Library', 'Application Support'];
const LINUX_LOCAL_DATA_DIRS: readonly string[] = ['.local', 'share'];
const VERSION_SEPARATOR = '.';

/**
 * 사용자 로컬 데이터 디렉터리. wrapper 들이 쓰는 dirs::data_local_dir() 와 같은 규칙이다.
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
 * 확장 저장소(globalStorage)는 확장을 제거할 때 VS Code 가 지우므로 쓰지 않는다. 지워지면 공식 확장 설정이 없는 파일을
 * 가리켜 모든 창에서 에이전트가 시작되지 않는다 (VS Code 1.142.0 확인). 이 위치의 wrapper 는 airlock 을 제거해도 남고,
 * airlock 과 무관한 세션은 그대로 통과시키므로 에이전트는 계속 동작한다.
 */
export function wrapperBaseDir(storageRootOverride: string | undefined, platform: string, env: NodeJS.ProcessEnv, home: string): string {
    if (storageRootOverride !== undefined) {
        return storageRootOverride;
    }
    const pathApi = platform === WINDOWS_PLATFORM ? win32 : posix;
    return pathApi.join(localDataDir(platform, env, home), APP_DIR_NAME);
}

/** 플랫폼별 실행 파일 이름. */
export function executableFileName(stem: string, platform: string): string {
    return platform === WINDOWS_PLATFORM ? `${stem}${WINDOWS_EXE_SUFFIX}` : stem;
}

/**
 * 공식 확장 설정 값이 airlock wrapper 실행 파일(절대경로, 파일 이름이 정확히 같음)을 가리키면 그 경로를, 아니면 undefined 를 반환한다.
 * 원격 창에서는 위치를 새로 정하지 않고 이 경로의 wrapper 만 새 것으로 바꾼다.
 */
export function deployedWrapperPath(current: string | undefined, stem: string, platform: string): string | undefined {
    const value = current?.trim() ?? '';
    const windows = platform === WINDOWS_PLATFORM;
    const pathApi = windows ? win32 : posix;
    const name = executableFileName(stem, platform);
    const base = pathApi.basename(value);
    const matches = windows ? base.toLowerCase() === name.toLowerCase() : base === name;
    return value !== '' && pathApi.isAbsolute(value) && matches ? value : undefined;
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
 * 공식 확장의 CLI 실행 파일 설정 값을 보고 할 일을 정한다.
 * - 비어 있으면 airlock wrapper 로 지정한다.
 * - 이미 같은 경로면 그대로 둔다.
 * - 공식 CLI 를 직접 가리키면 airlock wrapper 로 바꾸고 그 CLI 를 옮긴다.
 * - 다른 위치의 airlock wrapper 면 고정 위치로 바꾼다.
 * - 그 외의 사용자 wrapper 는 덮어쓰기 전에 묻는다.
 */
export function decideWrapperSetting(current: string | undefined, target: string, windows: boolean, stems: WrapperStems): WrapperDecision {
    const value = current?.trim() ?? '';
    if (value === '') {
        return { action: 'set' };
    }
    if (samePath(value, target, windows)) {
        return { action: 'keep' };
    }
    const stem = fileStem(value, windows);
    if (stem === stems.cli) {
        return { action: 'set', migrateCliPath: value };
    }
    if (stem === stems.wrapper) {
        return { action: 'set' };
    }
    return { action: 'ask' };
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

function isExtensionInfo(value: unknown): value is RemoteExtensionInfo {
    const info = value as RemoteExtensionInfo | null;
    return typeof info === 'object' && info !== null && typeof info.id === 'string' && typeof info.version === 'string';
}

/** 확장 ID 별 상태 확인 응답을 검증한다. 형식이 다르면 undefined. */
export function parseInventory(raw: unknown): RemoteInventory | undefined {
    if (!isExtensionInfo(raw)) {
        return undefined;
    }
    const inventory = raw as Partial<RemoteInventory>;
    if (typeof inventory.protocolVersion !== 'number') {
        return undefined;
    }
    const duplicates = Array.isArray(inventory.duplicates) ? inventory.duplicates.filter(isExtensionInfo) : [];
    const conflicts = Array.isArray(inventory.conflicts) ? inventory.conflicts.filter((command): command is string => typeof command === 'string') : [];
    return { ...(inventory as RemoteInventory), duplicates, conflicts };
}
