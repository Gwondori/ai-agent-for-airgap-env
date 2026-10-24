/**
 * 프록시 MCP 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** 프록시 툴이 원격 경로를 해석하는 데 필요한 세션 정보. */
export interface RemoteContext {
    remoteAuthority: string;
    /** 원격 프로젝트 루트의 POSIX 경로. */
    remoteRoot: string;
    /** 로컬 shadow 디렉터리 경로. CLI 는 이 경로를 작업 디렉터리로 본다. */
    shadowPath: string;
    /** 로컬 OS 가 Windows 인지 여부. shadow 경로 비교 규칙이 달라진다. */
    windows: boolean;
}

/** Read 툴 입력. 이름은 공식 CLI 내장 Read 툴의 파라미터와 같다. */
export interface ReadArgs {
    file_path: string;
    offset?: number;
    limit?: number;
}

/** Bash 툴 입력. 이름은 공식 CLI 내장 Bash 툴의 파라미터와 같다. */
export interface BashArgs {
    command: string;
    /** 밀리초 단위 시간 제한. */
    timeout?: number;
    /** 명령 설명. 실행에는 쓰지 않는다. */
    description?: string;
}

/** Write 툴 입력. 이름은 공식 CLI 내장 Write 툴의 파라미터와 같다. */
export interface WriteArgs {
    file_path: string;
    content: string;
}

/** Edit 툴 입력. 이름은 공식 CLI 내장 Edit 툴의 파라미터와 같다. */
export interface EditArgs {
    file_path: string;
    old_string: string;
    new_string: string;
    replace_all?: boolean;
}

/** Glob 툴 입력. 이름은 공식 CLI 내장 Glob 툴의 파라미터와 같다. */
export interface GlobArgs {
    pattern: string;
    /** 검색 기준 디렉터리. 없으면 원격 프로젝트 루트. */
    path?: string;
}

/** Grep 결과 형식. 공식 CLI 내장 Grep 툴과 같다. */
export type GrepOutputMode = 'content' | 'files_with_matches' | 'count';

/** Grep 툴 입력. 이름은 공식 CLI 내장 Grep 툴의 파라미터와 같다. */
export interface GrepArgs {
    pattern: string;
    path?: string;
    glob?: string;
    type?: string;
    output_mode?: GrepOutputMode;
    '-i'?: boolean;
    '-n'?: boolean;
    '-A'?: number;
    '-B'?: number;
    '-C'?: number;
    context?: number;
    head_limit?: number;
    offset?: number;
    multiline?: boolean;
}

/** Edit 적용 결과. */
export type EditResult = { ok: true; text: string; count: number } | { ok: false; error: string };

/** 읽은 뒤 쓰기 확인 결과. ok 가 아니면 이유를 담는다. */
export type ReadCheck = 'ok' | 'not-read' | 'modified';

/** 경로 해석 결과. */
export type PathResolution = { ok: true; path: string } | { ok: false; error: string };

/** 툴 실행 결과. CLI 에는 text 가 전달되고 isError 이면 실패로 표시된다. */
export interface ToolOutput {
    text: string;
    isError: boolean;
}

/** 프록시 MCP 서버 접속 정보. */
export interface ServerEndpoint {
    port: number;
    /** MCP 접속 토큰. 원격 명령 실행 권한이 있으므로 shadow 밖(--mcp-config 파일)에만 둔다. */
    token: string;
    /**
     * 훅 접속 토큰. 훅 엔드포인트만 호출할 수 있다. shadow 프로젝트 설정에 그대로 기록된다.
     * 이 필드가 생기기 전에 저장된 접속 정보에는 없을 수 있다.
     */
    hookToken?: string;
}
