/**
 * shadow 폴더와 워크스페이스 파일 구성 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 * 에이전트와 무관한 공용 규칙만 둔다. 에이전트별 세션 파일은 각 에이전트 폴더의 session 도메인이 만든다.
 */

import { createHash } from 'node:crypto';
import { isAbsolute, posix, relative, sep } from 'node:path';

import type { AutoAttachDecision, AutoAttachMode, FolderChoice, FolderRef, ShadowPlan, WorkspaceConfig, WorkspaceFolderEntry } from './model';

/** 원격 워크스페이스 폴더 URI 스킴. */
export const REMOTE_SCHEME = 'vscode-remote';
/** 공식 확장을 로컬(UI) 확장 호스트에서 실행시키는 extensionKind 값. */
export const UI_EXTENSION_KIND = 'ui';
/** 원격 창의 통합 터미널 시작 경로 설정. */
export const TERMINAL_CWD_SETTING = 'terminal.integrated.cwd';
/** 확장 실행 위치 설정. */
export const EXTENSION_KIND_SETTING = 'remote.extensionKind';
/** airlock.autoAttach 기본값. */
export const DEFAULT_AUTO_ATTACH_MODE: AutoAttachMode = 'ask';

const AUTO_ATTACH_MODES: readonly AutoAttachMode[] = ['ask', 'always', 'never'];

/**
 * shadow 디렉터리 이름 규칙. 바꾸면 shadow 경로가 달라져 Claude Code 대화 목록이 보이지 않는다.
 * Claude Code 는 대화 기록을 작업 폴더(shadow) 경로별로 저장한다.
 */
const HASH_ALGORITHM = 'sha256';
const DIR_NAME_LENGTH = 16;
/** 탐색기에 보이는 shadow 폴더 이름 뒤에 붙는 표시. 표시 이름만 바뀌고 경로는 바뀌지 않는다. */
const DISPLAY_SUFFIX = ' (Airlock)';
/** Claude Code 전용이던 이전 버전의 표시. 기존 워크스페이스 파일을 이전할 때 바꾼다. */
const LEGACY_DISPLAY_SUFFIX = ' (Claude)';
const WORKSPACE_EXTENSION = '.code-workspace';
const INVALID_FILE_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;
const FILE_NAME_REPLACEMENT = '_';
const PARENT_DIR = '..';

/** 원격 프로젝트로 취급할 첫 번째 원격 폴더를 찾는다. */
export function findRemoteRoot(folders: readonly FolderRef[]): FolderRef | undefined {
    return folders.find((folder) => folder.scheme === REMOTE_SCHEME);
}

/** 원격 authority 와 경로로 shadow 디렉터리 이름을 만든다. 같은 입력은 항상 같은 이름이 된다. */
export function shadowDirName(remoteAuthority: string, remotePath: string): string {
    return createHash(HASH_ALGORITHM).update(`${remoteAuthority}\n${remotePath}`).digest('hex').slice(0, DIR_NAME_LENGTH);
}

/** 탐색기에 표시할 shadow 폴더 이름을 만든다. */
export function shadowDisplayName(remotePath: string): string {
    const base = posix.basename(remotePath) || remotePath;
    return `${base}${DISPLAY_SUFFIX}`;
}

/** OS 에서 파일 이름으로 쓸 수 없는 문자를 치환한다. */
export function safeFileName(name: string): string {
    return name.replace(INVALID_FILE_NAME_CHARS, FILE_NAME_REPLACEMENT);
}

/** 원격 폴더에 대응하는 shadow 폴더 정보를 만든다. */
export function planShadow(remote: FolderRef): ShadowPlan {
    const dirName = shadowDirName(remote.authority, remote.path);
    const base = posix.basename(remote.path) || dirName;
    return {
        dirName,
        displayName: shadowDisplayName(remote.path),
        workspaceFileName: `${safeFileName(base)}${WORKSPACE_EXTENSION}`,
        remoteAuthority: remote.authority,
        remotePath: remote.path,
    };
}

/**
 * airlock 워크스페이스 파일 내용을 만든다.
 * shadow 를 첫 번째 폴더로 두어 공식 확장의 작업 폴더가 되게 하고, 이 창에서만 주어진 공식 확장들을 UI 확장 호스트에서 실행시킨다.
 */
export function buildWorkspaceConfig(plan: ShadowPlan, shadowUri: string, remoteFolders: readonly WorkspaceFolderEntry[], extensionIds: readonly string[]): WorkspaceConfig {
    return {
        folders: [{ name: plan.displayName, uri: shadowUri }, ...remoteFolders],
        remoteAuthority: plan.remoteAuthority,
        settings: {
            [EXTENSION_KIND_SETTING]: Object.fromEntries(extensionIds.map((id) => [id, [UI_EXTENSION_KIND]])),
            [TERMINAL_CWD_SETTING]: plan.remotePath,
        },
    };
}

/**
 * 이전 버전이 만든 워크스페이스 파일 내용을 현재 규칙에 맞춘다. 바꿀 것이 없거나 형식이 다르면 undefined 를 반환한다.
 * - remote.extensionKind 에 없는 에이전트 확장을 로컬 실행으로 더한다. 사용자가 둔 다른 값은 그대로 둔다.
 * - 첫 번째 폴더(shadow) 표시 이름의 이전 표시를 현재 표시로 바꾼다. 폴더 경로(uri)는 바꾸지 않는다.
 * 그 외 설정과 폴더는 건드리지 않는다.
 */
export function migrateWorkspaceConfig(raw: unknown, extensionIds: readonly string[]): Record<string, unknown> | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return undefined;
    }
    const config = raw as Record<string, unknown>;
    const settings = typeof config.settings === 'object' && config.settings !== null && !Array.isArray(config.settings) ? (config.settings as Record<string, unknown>) : undefined;
    const kinds = typeof settings?.[EXTENSION_KIND_SETTING] === 'object' && settings[EXTENSION_KIND_SETTING] !== null ? (settings[EXTENSION_KIND_SETTING] as Record<string, unknown>) : undefined;
    if (!settings || !kinds || !Array.isArray(config.folders)) {
        return undefined;
    }
    const missing = extensionIds.filter((id) => !(id in kinds));
    const folders = config.folders as unknown[];
    const first = folders[0] as { name?: unknown } | undefined;
    const legacyName = typeof first?.name === 'string' && first.name.endsWith(LEGACY_DISPLAY_SUFFIX) ? first.name : undefined;
    if (missing.length === 0 && legacyName === undefined) {
        return undefined;
    }
    const migratedKinds = { ...kinds, ...Object.fromEntries(missing.map((id) => [id, [UI_EXTENSION_KIND]])) };
    const migratedFolders = legacyName === undefined ? folders : [{ ...(first as object), name: `${legacyName.slice(0, -LEGACY_DISPLAY_SUFFIX.length)}${DISPLAY_SUFFIX}` }, ...folders.slice(1)];
    return { ...config, folders: migratedFolders, settings: { ...settings, [EXTENSION_KIND_SETTING]: migratedKinds } };
}

/** 설정 값을 자동 attach 모드로 변환한다. 알 수 없는 값은 기본값으로 본다. */
export function parseAutoAttachMode(value: unknown): AutoAttachMode {
    return AUTO_ATTACH_MODES.find((mode) => mode === value) ?? DEFAULT_AUTO_ATTACH_MODE;
}

/** 자동 attach 대상 창인지 확인한다. 열린 방법이나 SSH 별칭과 무관하게 원격 단일 폴더 창이면 대상이다. */
export function isAutoAttachTarget(remoteName: string | undefined, hasWorkspaceFile: boolean, folders: readonly FolderRef[]): boolean {
    return remoteName !== undefined && !hasWorkspaceFile && folders.length === 1 && folders[0].scheme === REMOTE_SCHEME;
}

/**
 * 자동 attach 여부를 정한다.
 * 직전 detach 로 다시 연 창은 건너뛴다. 그 외에는 전역 never, 폴더별 never, 전역·폴더별 always 순으로 따르고 나머지는 묻는다.
 */
export function decideAutoAttach(mode: AutoAttachMode, folderChoice: FolderChoice | undefined, skipOnce: boolean): AutoAttachDecision {
    if (skipOnce || mode === 'never' || folderChoice === 'never') {
        return 'none';
    }
    if (mode === 'always' || folderChoice === 'always') {
        return 'attach';
    }
    return 'ask';
}

/** child 가 parent 디렉터리 하위 경로인지 확인한다. 현재 OS 의 경로 규칙을 따른다. */
export function isUnderDirectory(child: string, parent: string): boolean {
    const rel = relative(parent, child);
    return rel !== '' && rel.split(sep)[0] !== PARENT_DIR && !isAbsolute(rel);
}
