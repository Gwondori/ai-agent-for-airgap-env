/**
 * airlock 과 airlock-remote 사이의 Codex 용 계약.
 *
 * airlock(UI 확장 호스트)은 원격에 공식 Codex 확장과 같은 버전의 Codex 실행 파일을 올리고, airlock-remote(원격 확장 호스트)에
 * exec-server 를 띄우게 한다. 로컬 Codex CLI(app-server)는 그 exec-server 를 원격 실행 환경으로 등록해 명령과 파일 작업을 원격에서 처리한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

/** 계약 버전. 필드 의미가 바뀌면 올리고 양쪽 확장을 함께 배포한다. */
export const CODEX_PROTOCOL_VERSION = 1;

/** 원격 Codex 상태를 확인하는 명령 ID. */
export const CODEX_STATUS_COMMAND = 'airlock-remote.codexStatus';
/** airlock 이 올린 Codex 압축 파일을 설치하는 명령 ID. */
export const CODEX_INSTALL_COMMAND = 'airlock-remote.codexInstall';
/** exec-server 를 시작하고(이미 같은 버전으로 실행 중이면 재사용) 로컬에서 접속할 정보를 돌려주는 명령 ID. */
export const CODEX_START_COMMAND = 'airlock-remote.codexStart';

/** 세 명령의 요청. */
export interface CodexRequest {
    version: number;
    /** 공식 Codex 확장(openai.chatgpt) 버전. 원격 Codex 실행 파일을 이 버전의 번들과 같게 맞춘다. */
    extensionVersion: string;
}

/** 원격 플랫폼에 맞는 Codex 번들 위치. */
export interface CodexTarget {
    /** Marketplace VSIX 플랫폼 이름 (예: linux-x64). */
    vsixTarget: string;
    /** VSIX 의 extension/bin 아래 디렉터리 이름 (예: linux-x86_64). 올리는 압축 파일의 최상위 디렉터리도 이 이름이다. */
    binDir: string;
}

/** 원격 Codex 상태. */
export interface CodexStatus {
    /** 원격 process.platform, process.arch. */
    platform: string;
    arch: string;
    /** 지원하지 않는 플랫폼이면 없다. */
    target?: CodexTarget;
    /** Codex 번들을 둘 디렉터리 (POSIX 절대경로). 그 안에 codex 실행 파일이 있다. */
    installDir?: string;
    installed: boolean;
    /** airlock 이 압축 파일(tar.gz)을 올릴 경로 (POSIX 절대경로). */
    uploadPath?: string;
    /** exec-server 가 이 버전으로 실행 중인지. */
    running: boolean;
    error?: string;
}

/** 설치 결과. */
export interface CodexInstallResult {
    ok: boolean;
    error?: string;
}

/** exec-server 접속 정보. */
export interface CodexEndpoint {
    ok: boolean;
    /** 로컬에서 접속할 exec-server 주소. VS Code 포트 전달 결과로 루프백 주소다 (예: ws://localhost:51234). */
    execServerUrl?: string;
    /** exec-server 접속 토큰. 로컬 app-server 의 environment/add 에 넘긴다. */
    authBearerToken?: string;
    error?: string;
}
