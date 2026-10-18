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
    token: string;
}
