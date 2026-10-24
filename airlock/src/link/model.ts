/**
 * 채팅 파일 링크 공용 타입. vscode API 에 의존하지 않는다.
 */

/** 대리 파일이 가리키는 원격 파일. */
export interface RemoteFileTarget {
    /** VS Code 원격 authority (예: `ssh-remote+host`). */
    remoteAuthority: string;
    /** 원격 POSIX 절대경로. */
    remotePath: string;
}
