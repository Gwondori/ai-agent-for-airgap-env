/**
 * Codex 세션 파일 데이터 타입. vscode API 에 의존하지 않는다.
 */

/**
 * shadow 디렉터리 옆에 기록하는 Codex 세션 메타데이터. airlock-codex-wrapper 가 읽어 요청을 원격 환경으로 바꾼다.
 * 필드 이름과 의미는 airlock-codex-wrapper 의 SessionMetadata(src/session/model.rs)와 일치해야 한다.
 */
export interface CodexSessionMetadata {
    version: number;
    /** shadow 디렉터리 경로. wrapper 가 요청의 작업 폴더와 같은지 확인한다. */
    shadowPath: string;
    remoteAuthority: string;
    /** 원격 프로젝트 경로. 원격 환경의 작업 폴더가 된다. */
    remotePath: string;
    /** 로컬 app-server 에 등록할 원격 환경 id. */
    environmentId: string;
    /** 원격 exec-server 의 로컬 접속 주소. 비어 있으면 아직 준비되지 않았다는 뜻이며 wrapper 는 채워질 때까지 기다린다. */
    execServerUrl: string;
    /** exec-server 접속 토큰. */
    authBearerToken?: string;
}
