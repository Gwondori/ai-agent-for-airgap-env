/**
 * Claude Code 대화 기록 이전 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 이전 방식(로컬 CLI + shadow 폴더)에서 로컬에 쌓인 대화 기록을, 원격에서 실행하는 CLI 가 읽는 위치로 옮기는 데 쓴다.
 */

/** 옛 airlock 세션 메타데이터(`shadows/<dirName>.json`) 중 이전에 필요한 부분. */
export interface LegacySession {
    /** shadow 디렉터리 이름. 원격 호스트와 원격 경로의 해시다. */
    dirName: string;
    /** 로컬 CLI 의 작업 폴더였던 shadow 디렉터리 경로. 대화 기록의 cwd 값과 같다. */
    shadowPath: string;
    remoteAuthority: string;
    /** 원격 프로젝트의 POSIX 경로. */
    remotePath: string;
}

/** 이전할 파일 하나와, 읽기 직전의 상태. 삭제 직전에 다시 확인해 그사이 바뀐 파일은 지우지 않는다. */
export interface MigrationFile {
    /** 대화 기록 폴더 기준 상대경로. 구분자는 `/` 다. */
    relativePath: string;
    size: number;
    mtimeMs: number;
}

/** 원격 프로젝트 하나의 대화 기록 이전 계획. */
export interface ClaudeMigrationPlan {
    session: LegacySession;
    /** 로컬 대화 기록 폴더의 절대경로. */
    localDir: string;
    /** 원격 대화 기록 폴더의 POSIX 절대경로. */
    remoteDir: string;
    /** 원격 CLI 가 기록할 작업 폴더 경로. 원격에서 실제 경로로 바꾼 remotePath 다. */
    remoteCwd: string;
    files: MigrationFile[];
    /** 대화 수. 폴더 바로 아래의 `<세션 id>.jsonl` 개수다. */
    conversationCount: number;
    totalBytes: number;
}

/** cwd 치환 결과. */
export interface CwdRewrite {
    bytes: Uint8Array;
    /** 바꾼 횟수. */
    replaced: number;
}
