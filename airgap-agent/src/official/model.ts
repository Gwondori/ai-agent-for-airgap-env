/**
 * 공식 에이전트 확장(Claude Code, Codex) 원격 설치 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 공식 확장은 원격 확장 호스트에서 실행되므로 원격 VS Code Server 에 설치되어 있어야 한다.
 * 원격이 Marketplace 에 닿지 못하면 VS Code 가 PC 에서 받아 원격에 올려 설치한다(VS Code 기본 동작). 업데이트도 같다.
 */

/** 공식 확장을 쓰는 에이전트. */
export type OfficialAgent = 'claude' | 'codex';

/** 공식 에이전트 확장. */
export interface OfficialExtension {
    agent: OfficialAgent;
    /** 확장 ID(`<publisher>.<name>`). */
    id: string;
    /** 화면에 보이는 이름. */
    name: string;
}

/** 이 창에서 한 설치 시도. */
export interface InstallRun {
    installing: boolean;
    /** 실패 이유. 없으면 undefined. */
    error: string | undefined;
}

/** 공식 확장 하나의 원격 상태. */
export interface OfficialItem extends OfficialExtension {
    /** 원격 확장 호스트에서 켜진 버전. 없으면 undefined. */
    version: string | undefined;
    installing: boolean;
    /** 마지막 설치 시도가 실패한 이유. 지금 설치되어 있으면 undefined. */
    error: string | undefined;
    /** 사용자가 쓰지 않는다고 했다([Don't Use]). 모든 호스트에 적용한다. */
    notUsed: boolean;
}

/** 공식 확장 원격 설치 상태. 원격 확장이 아직 응답하지 않아 모르면 known 이 false 다. */
export interface OfficialStatus {
    known: boolean;
    /** 원격 호스트 이름. 모르면 undefined. */
    host: string | undefined;
    items: OfficialItem[];
}
