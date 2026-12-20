/**
 * 로컬 확장과 원격 확장 사이의 Codex 전용 계약. 대화 기록 이전에 쓴다.
 *
 * 로컬 확장은 원격 파일을 vscode.workspace.fs 로 직접 읽고 쓴다. 원격 확장 호스트에서만 알 수 있는 값(원격 Codex 홈,
 * 원격 공식 Codex 확장의 CLI)과 VS Code 파일시스템 API 로는 할 수 없는 일(수정 시각 지정, 원격 Codex 색인 갱신)만 이 명령들로 맡긴다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다. 이 모듈은 vscode 에 의존하지 않는다.
 */

/** 원격 Codex 위치 확인 명령. 요청은 없고 응답은 CodexLocation 이다. */
export const CODEX_LOCATION_COMMAND = 'airgapAgentRemote.codexLocation';

export interface CodexLocation {
    /** 원격 공식 Codex 확장이 CLI 에 줄 Codex 홈(CODEX_HOME, 없으면 ~/.codex)의 절대경로. */
    codexHome: string;
    /** 원격 공식 Codex 확장이 실행하는 CLI 경로. 확장이 없거나 CLI 를 찾지 못하면 없다. */
    cliPath?: string;
    /** 원격 공식 Codex 확장 버전. 확장이 없으면 없다. */
    extensionVersion?: string;
}

/**
 * 원격 Codex 색인 갱신 명령. 요청은 CodexIndexRequest, 응답은 CodexIndexResult 다.
 * 옮긴 대화 파일에 로컬 원본의 수정 시각을 지정한 뒤, 원격 CLI(app-server)로 대화를 읽혀 색인(state DB)에 넣고 이름을 옮긴다.
 * 공식 확장은 대화 목록을 색인에서만 읽으므로 파일만 옮기면 목록에 나오지 않는다. 원격 확장은 Codex 홈의 sessions/·archived_sessions/ 아래 파일만 바꾼다.
 */
export const CODEX_INDEX_COMMAND = 'airgapAgentRemote.codexIndex';

export interface CodexIndexThread {
    /** 대화(thread) ID. */
    threadId: string;
    /** Codex 홈 기준 대화 파일 상대경로. 구분자는 `/` 다. */
    relativePath: string;
    /** 지정할 수정 시각(밀리초, Unix 시각). 대화 목록의 마지막 사용 시각이 된다. */
    mtimeMs: number;
    /** 대화 이름. 사용자가 이름을 붙이지 않았으면 없다. */
    name?: string;
}

export interface CodexIndexRequest {
    threads: CodexIndexThread[];
}

export interface CodexIndexedThread {
    threadId: string;
    /** 원격 색인에서 확인했다. */
    indexed: boolean;
    /** 확인하지 못한 이유. */
    error?: string;
    /** 원격 Codex 에 같은 ID 의 대화가 다른 파일로 이미 있으면 그 파일 경로. 다시 시도해도 색인되지 않는다. */
    existingPath?: string;
}

export interface CodexIndexResult {
    threads: CodexIndexedThread[];
}
