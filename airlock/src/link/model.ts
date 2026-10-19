/**
 * 채팅 파일 링크 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** 프록시 툴이 다룬 원격 파일. */
export interface RemoteFileHint {
    /** 원격 POSIX 절대경로. */
    path: string;
    /** 알고 있는 줄 수. 모르면 undefined. */
    lines?: number;
}
