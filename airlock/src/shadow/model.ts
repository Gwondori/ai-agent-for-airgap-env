/**
 * shadow 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** 워크스페이스 폴더 URI 를 vscode 타입과 무관하게 표현한 값. */
export interface FolderRef {
    scheme: string;
    authority: string;
    path: string;
}

/** 원격 폴더 하나에 대응하는 shadow 폴더 정보. */
export interface ShadowPlan {
    /** shadow 와 워크스페이스 파일을 구분하는 디렉터리 이름. */
    dirName: string;
    /** 탐색기에 표시할 shadow 폴더 이름. */
    displayName: string;
    /** airlock 이 생성하는 .code-workspace 파일 이름. */
    workspaceFileName: string;
    remoteAuthority: string;
    /** 원격 프로젝트의 POSIX 경로. */
    remotePath: string;
}

/** .code-workspace 파일의 폴더 항목. */
export interface WorkspaceFolderEntry {
    name?: string;
    uri: string;
}

/**
 * shadow 디렉터리 옆에 기록하는 세션 메타데이터. airlock-wrapper 가 읽어 세션 인자를 보정한다.
 * 필드 이름과 의미는 airlock-wrapper 의 SessionMetadata 와 일치해야 한다.
 */
export interface SessionMetadata {
    version: number;
    /** shadow 디렉터리 경로. wrapper 가 cwd 와 같은지 확인한다. */
    shadowPath: string;
    remoteAuthority: string;
    remotePath: string;
    /** wrapper 가 제거할 --add-dir 값. 공식 확장이 넘기는 원격 폴더 fsPath 와 같은 문자열이다. */
    dropAddDirs: string[];
    disallowedTools: string[];
    /** wrapper 가 --tools 로 넘길 내장 툴 허용 목록. 목록에 없는 내장 툴은 세션에서 제공되지 않는다. MCP 툴은 영향받지 않는다. */
    builtinTools?: string[];
    /** wrapper 가 --mcp-config 로 넘길 MCP 설정 파일 경로. 토큰이 인자에 남지 않도록 파일로 전달한다. */
    mcpConfigPath: string;
    /**
     * --append-system-prompt 로 덧붙일 문장. 공식 확장(SDK)은 시스템 프롬프트를 initialize 메시지로 보내므로
     * 이 플래그는 적용되지 않는다. airlock 은 대신 shadow 의 CLAUDE.md 로 안내하며 이 값은 비워 둔다.
     */
    appendSystemPrompt?: string;
}

/** airlock 이 생성하는 .code-workspace 파일 내용. */
export interface WorkspaceConfig {
    folders: WorkspaceFolderEntry[];
    remoteAuthority: string;
    settings: Record<string, unknown>;
}

/** airlock.autoAttach 설정 값. */
export type AutoAttachMode = 'ask' | 'always' | 'never';

/** 폴더별로 기억하는 자동 attach 선택. */
export type FolderChoice = 'always' | 'never';

/** 자동 attach 판단 결과. attach 는 바로 전환, ask 는 사용자에게 묻기, none 은 아무것도 하지 않음. */
export type AutoAttachDecision = 'attach' | 'ask' | 'none';
