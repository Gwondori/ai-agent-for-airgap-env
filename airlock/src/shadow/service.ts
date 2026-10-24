/**
 * shadow 폴더와 워크스페이스 파일 구성 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 */

import { createHash } from 'node:crypto';
import { isAbsolute, posix, relative, sep } from 'node:path';

import type { HookSettings } from '../claude-code/hook/model';
import type { AutoAttachDecision, AutoAttachMode, FolderChoice, FolderRef, SessionMetadata, ShadowPlan, WorkspaceConfig, WorkspaceFolderEntry } from './model';

/** 원격 워크스페이스 폴더 URI 스킴. */
export const REMOTE_SCHEME = 'vscode-remote';
/** 공식 확장을 로컬(UI) 확장 호스트에서 실행시키는 extensionKind 값. */
export const UI_EXTENSION_KIND = 'ui';
/** 원격 창의 통합 터미널 시작 경로 설정. */
export const TERMINAL_CWD_SETTING = 'terminal.integrated.cwd';
/** 확장 실행 위치 설정. */
export const EXTENSION_KIND_SETTING = 'remote.extensionKind';
/** wrapper 와 공유하는 세션 메타데이터 형식 버전. */
export const SESSION_METADATA_VERSION = 1;
/**
 * airlock 세션에서 허용하는 공식 CLI 내장 툴 (--tools). 로컬 파일시스템과 로컬 프로세스에 접근하지 않는 툴만 둔다.
 * 목록에 없는 내장 툴은 새로 추가된 것이라도 기본으로 꺼진다. 현재 버전에 없는 이름은 CLI 가 무시한다 (CLI 2.1.301 확인).
 * Agent 는 Task 의 별칭이며, 이름이 바뀌어도 동작하도록 둘 다 둔다.
 */
export const BUILTIN_TOOL_ALLOWLIST: readonly string[] = [
    'Task', 'Agent', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'TodoWrite', 'ToolSearch', 'Skill',
    'WebFetch', 'WebSearch', 'WaitForMcpServers', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool',
    'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'PushNotification', 'SendMessage', 'ListAgents', 'TaskStop',
    'ReportFindings', 'Workflow', 'RemoteTrigger',
];
/**
 * 로컬 파일시스템과 로컬 프로세스에 접근하는 공식 CLI 내장 툴 (CLI 2.1.301 기준). --disallowedTools 로도 차단한다.
 * --tools 허용 목록이 적용되지 않는 경우를 대비한 이중 차단이다.
 */
export const LOCAL_TOOLS: readonly string[] = ['Bash', 'PowerShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'Glob', 'Grep', 'LSP', 'Monitor', 'EnterWorktree', 'ExitWorktree', 'DesignSync'];
/** shadow 에 생성하는 프로젝트 메모리 파일. CLI 는 cwd 의 이 파일을 프로젝트 지침으로 읽는다. */
export const PROJECT_INSTRUCTIONS_FILE = 'CLAUDE.md';
/** shadow 의 프로젝트 설정 디렉터리와 파일. CLI 는 cwd 의 이 파일을 프로젝트 설정으로 읽는다 (--setting-sources 에 project 포함). */
export const PROJECT_SETTINGS_DIR = '.claude';
export const PROJECT_SETTINGS_FILE = 'settings.json';
/** shadow 의 프로젝트 MCP 설정 파일. CLI 는 cwd 의 이 파일을 프로젝트 MCP 서버로 읽는다. */
export const PROJECT_MCP_CONFIG_FILE = '.mcp.json';
/** airlock.autoAttach 기본값. */
export const DEFAULT_AUTO_ATTACH_MODE: AutoAttachMode = 'ask';

const AUTO_ATTACH_MODES: readonly AutoAttachMode[] = ['ask', 'always', 'never'];

const HASH_ALGORITHM = 'sha256';
const DIR_NAME_LENGTH = 16;
const DISPLAY_SUFFIX = ' (Claude)';
const WORKSPACE_EXTENSION = '.code-workspace';
const METADATA_EXTENSION = '.json';
const MCP_CONFIG_EXTENSION = '.mcp.json';
const SESSION_MARKER_EXTENSION = '.session.json';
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
 * shadow 를 첫 번째 폴더로 두어 공식 확장의 cwd 가 되게 하고, 이 창에서만 공식 확장을 UI 확장 호스트에서 실행시킨다.
 */
export function buildWorkspaceConfig(plan: ShadowPlan, shadowUri: string, remoteFolders: readonly WorkspaceFolderEntry[], extensionId: string): WorkspaceConfig {
    return {
        folders: [{ name: plan.displayName, uri: shadowUri }, ...remoteFolders],
        remoteAuthority: plan.remoteAuthority,
        settings: {
            [EXTENSION_KIND_SETTING]: { [extensionId]: [UI_EXTENSION_KIND] },
            [TERMINAL_CWD_SETTING]: plan.remotePath,
        },
    };
}

/** shadow 디렉터리 옆에 둘 세션 메타데이터 파일 이름. wrapper 는 cwd 디렉터리 이름에 .json 을 붙여 찾는다. */
export function sessionMetadataFileName(dirName: string): string {
    return `${dirName}${METADATA_EXTENSION}`;
}

/** shadow 디렉터리 옆에 둘 MCP 설정 파일 이름. wrapper 가 --mcp-config 로 CLI 에 넘긴다. */
export function mcpConfigFileName(dirName: string): string {
    return `${dirName}${MCP_CONFIG_EXTENSION}`;
}

/** wrapper 가 shadow 디렉터리 옆에 남기는 세션 표시 파일 이름. airlock-wrapper 의 marker_path 와 같아야 한다. */
export function sessionMarkerFileName(dirName: string): string {
    return `${dirName}${SESSION_MARKER_EXTENSION}`;
}

/** shadow 의 CLAUDE.md 에 기록할 안내 문서를 만든다. 원격 프로젝트 위치와 파일 작업 방법을 Claude 에게 알린다. */
export function buildProjectInstructions(plan: ShadowPlan): string {
    return [
        '# Airlock remote project',
        '',
        '<!-- Generated by Airlock. This file is overwritten on every attach. -->',
        '',
        'This session works on a remote project through Airlock.',
        '',
        `- Remote host: ${plan.remoteAuthority}`,
        `- Remote project root: ${plan.remotePath} (POSIX path on the remote host)`,
        '- The local working directory is a placeholder created by Airlock and does not contain the project files.',
        '- Built-in local file and shell tools are disabled. Use the Airlock MCP tools with remote POSIX paths instead. They take the same parameters as the built-in tools:',
        '  - `mcp__airlock__Read`, `mcp__airlock__Write`, `mcp__airlock__Edit` for files. Read a file before writing or editing it.',
        '  - `mcp__airlock__Glob` (file names) and `mcp__airlock__Grep` (file contents, ripgrep) for searching.',
        '  - `mcp__airlock__Bash` for shell commands. Prefer the dedicated file and search tools over `cat`, `sed`, `find` and `grep` in Bash.',
        '- When you mention project files in chat, link them with paths relative to the remote project root, for example `[src/main.c](src/main.c#L10)`. Links with absolute remote paths cannot be opened from the chat.',
        '- `mcp__airlock__Bash` starts every command in the remote project root. `cd` does not persist between calls; chain commands with `cd dir && ...` instead.',
        '- If no Airlock MCP tools are available, tell the user that remote file access is not available in this session. Do not guess file contents and do not suggest opening the project locally.',
        '',
    ].join('\n');
}

/**
 * shadow 의 프로젝트 설정을 만든다. 로컬 툴을 거부 규칙으로 막는다.
 * wrapper 를 거치지 않고 실행된 세션(공식 확장이 wrapper 설정을 읽지 못한 경우)에서도 cwd 가 shadow 이면 적용된다.
 * 거부된 툴은 권한 모드와 무관하게 툴 목록에서 빠진다 (CLI 2.1.301 확인).
 * shadow 의 프로젝트 MCP 설정(.mcp.json)에 둔 airlock 서버를 승인해, wrapper 없이 시작된 세션에서도 원격 툴을 쓸 수 있게 한다.
 * hooks 가 있으면 airlock HTTP 훅(편집 미리보기, 링크 대리 파일)을 함께 등록한다.
 */
export function buildProjectSettings(mcpServerName: string, hooks?: HookSettings): object {
    const settings = { permissions: { deny: [...LOCAL_TOOLS] }, enabledMcpjsonServers: [mcpServerName] };
    return hooks ? { ...settings, hooks } : settings;
}

/**
 * wrapper 가 읽을 세션 메타데이터를 만든다.
 * dropAddDirs 에는 공식 확장이 --add-dir 로 넘기는 원격 폴더 fsPath 를 그대로 넣는다. 같은 UI 확장 호스트에서 계산하므로 문자열이 일치한다.
 */
export function buildSessionMetadata(plan: ShadowPlan, shadowPath: string, dropAddDirs: readonly string[], mcpConfigPath: string): SessionMetadata {
    return {
        version: SESSION_METADATA_VERSION,
        shadowPath,
        remoteAuthority: plan.remoteAuthority,
        remotePath: plan.remotePath,
        dropAddDirs: [...dropAddDirs],
        disallowedTools: [...LOCAL_TOOLS],
        builtinTools: [...BUILTIN_TOOL_ALLOWLIST],
        mcpConfigPath,
    };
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
