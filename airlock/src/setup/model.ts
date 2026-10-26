/**
 * 설치·초기 설정 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/**
 * 공식 확장의 CLI 실행 파일 설정(claudeCode.claudeProcessWrapper, chatgpt.cliExecutable)에 대해 할 일.
 * set 은 airlock wrapper 로 지정하며, migrateCliPath 가 있으면 사용자가 지정해 둔 CLI 를 wrapper 가 계속 쓰도록 옮긴다.
 * ask 는 사용자가 지정한 다른 wrapper 가 있어 덮어쓰기 전에 묻는다.
 */
export type WrapperDecision = { action: 'keep' } | { action: 'set'; migrateCliPath?: string } | { action: 'ask' };

/** 설정 값의 실행 파일 이름(확장자 제외, 대소문자 무시)으로 무엇을 가리키는지 판단하는 기준. */
export interface WrapperStems {
    /** airlock wrapper 실행 파일 이름. 다른 위치의 airlock wrapper 는 묻지 않고 바꾼다. */
    wrapper: string;
    /** 공식 CLI 실행 파일 이름. CLI 를 직접 가리키면 wrapper 로 바꾸고 그 CLI 를 옮긴다. */
    cli: string;
}

/** 공식 확장 설정이 가리키는 에이전트 wrapper. 원격 창에서 실행되는 wrapper 를 새 것으로 바꿀 때 쓴다. */
export interface WrapperSetting {
    /** airlock wrapper 실행 파일 이름(확장자 제외). */
    stem: string;
    /** 공식 확장의 CLI 실행 파일 사용자 설정 값. 없으면 undefined. */
    current: string | undefined;
}

/** airlock.vsix 에 함께 들어 있는 airlock-remote 정보. 패키징 스크립트가 기록한다. */
export interface BundledRemote {
    version: string;
    /** 확장 ID(`<publisher>.<name>`). 이전 패키지에는 없다. 확장 ID 별 상태 확인 명령을 부르는 데 쓴다. */
    id?: string;
}
