/**
 * 로컬 확장과 원격 확장 사이의 Claude Code 전용 계약. 대화 기록 이전에 쓴다.
 *
 * 로컬 확장은 원격 파일을 vscode.workspace.fs 로 직접 읽고 쓴다. 원격 확장 호스트에서만 알 수 있는 값(원격 CLI 설정 디렉터리,
 * 원격 경로의 실제 경로)과 VS Code 파일시스템 API 로는 할 수 없는 일(수정 시각 지정)만 이 명령들로 맡긴다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다. 이 모듈은 vscode 에 의존하지 않는다.
 */

/** 공식 Claude Code 확장 ID. */
export const CLAUDE_CODE_EXTENSION_ID = 'anthropic.claude-code';

/** 원격 Claude Code 위치 확인 명령. 요청은 ClaudeLocationRequest, 응답은 ClaudeLocation 이다. */
export const CLAUDE_LOCATION_COMMAND = 'airgapAgentRemote.claudeLocation';

export interface ClaudeLocationRequest {
    /** 원격 프로젝트 폴더의 POSIX 절대경로. */
    projectPath: string;
}

export interface ClaudeLocation {
    /** 원격 CLI 설정 디렉터리(CLAUDE_CONFIG_DIR, 없으면 ~/.claude)의 절대경로. 대화 기록은 그 아래 projects/ 에 있다. */
    configDir: string;
    /** 프로젝트 폴더의 실제 경로. CLI 는 실제 경로(process.cwd())로 대화 기록 폴더 이름을 만든다. 확인하지 못하면 요청 경로 그대로다. */
    projectPath: string;
    /** 원격 CLI 의 대화 보관 기간. 계약 버전 5 부터 있다. */
    retention: ClaudeRetention;
}

/**
 * 보관 기간을 정한 설정의 종류. CLI 설정 우선순위가 높은 것부터 managed > local > project > user 이고, 아무 데도 없으면 default 다.
 * - managed: 관리자 정책 파일(managed-settings.json, managed-settings.d). 사용자가 바꿀 수 없다.
 * - local: 프로젝트의 .claude/settings.local.json
 * - project: 프로젝트의 .claude/settings.json
 * - user: CLI 설정 디렉터리의 settings.json
 */
export type ClaudeRetentionSource = 'managed' | 'local' | 'project' | 'user' | 'default';

/**
 * 원격 CLI 가 대화 기록을 보관하는 기간(cleanupPeriodDays). CLI 는 시작할 때 이 기간 동안 쓰지 않은 대화를 지운다.
 * 이 확장은 이 설정을 바꾸지 않고 읽기만 한다. 서버에서 내려오는 관리 설정은 원격 확장이 볼 수 없으므로 반영하지 못한다.
 */
export interface ClaudeRetention {
    days: number;
    source: ClaudeRetentionSource;
    /** 값을 정한 설정 파일의 POSIX 절대경로. default 이면 없다. */
    file?: string;
    /** 사용자 설정 파일의 POSIX 절대경로. 사용자가 보관 기간을 바꿀 때 여는 파일이다. */
    userSettingsFile: string;
}

/**
 * 원격 파일 수정 시각 지정 명령. 요청은 SetModifiedTimesRequest, 응답은 SetModifiedTimesResult 다.
 * 옮긴 대화 기록에 로컬 원본의 수정 시각을 남겨, 대화 목록이 옮긴 날짜가 아니라 원래 날짜로 보이게 한다.
 * 원격 확장은 원격 CLI 설정 디렉터리의 projects/ 아래 파일만 바꾼다.
 */
export const SET_MODIFIED_TIMES_COMMAND = 'airgapAgentRemote.claudeSetModifiedTimes';

export interface ModifiedTime {
    /** 원격 파일의 POSIX 절대경로. */
    path: string;
    /** 수정 시각(밀리초, Unix 시각). */
    mtimeMs: number;
}

export interface SetModifiedTimesRequest {
    files: ModifiedTime[];
}

export interface SetModifiedTimesResult {
    /** 바꾸지 못한 파일 경로. */
    failed: string[];
}
