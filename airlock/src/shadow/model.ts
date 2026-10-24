/**
 * shadow 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 * 에이전트(Claude Code, Codex)와 무관한 공용 타입만 둔다. 에이전트별 세션 파일 타입은 각 에이전트 폴더에 둔다.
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
