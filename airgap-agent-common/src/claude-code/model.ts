/**
 * 로컬 확장과 원격 확장 사이의 Claude Code 전용 계약. 대화 기록 이전에 쓴다.
 *
 * 로컬 확장은 원격 파일을 vscode.workspace.fs 로 직접 읽고 쓴다. 원격 확장 호스트에서만 알 수 있는 값(원격 CLI 설정 디렉터리,
 * 원격 경로의 실제 경로)과 VS Code 파일시스템 API 로는 할 수 없는 일(수정 시각 지정)만 이 명령들로 맡긴다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다. 이 모듈은 vscode 에 의존하지 않는다.
 */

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
