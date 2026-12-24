/**
 * 인터넷 중계(로컬 쪽) 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 켜는 단위는 Remote-SSH 호스트다. 켜면 Remote-SSH 호스트별 프록시 설정에 원격 루프백 프록시 주소를 쓰고, 이 확장이 켠 호스트와 포트를
 * 기록한다(설정 동기화로 다른 PC 에도 간다). 기록과 Remote-SSH 설정이 같을 때만 켜진 것으로 본다. 사용자가 그 설정을 다른 값으로
 * 바꿨으면 사용자 값을 따르고 건드리지 않는다. 설정이 아예 없으면(직접 지웠거나 확장을 지웠다 다시 깔았음) 꺼진 것으로 본다.
 *
 * 확장을 지워도 VS Code 는 사용자 설정을 지우지 않는다. 그래서 쓴 값을 확장 설치 폴더의 기록 파일에도 남기고, 제거 훅이 그 값만 지운다.
 */

import type { RelayInternet, RelayProxyState } from 'airgap-agent-common/relay';

/** 이 확장이 중계를 켠 호스트 하나. */
export interface RelayHostRecord {
    /** 원격 127.0.0.1 의 프록시 포트. */
    port: number;
}

/** Remote-SSH 호스트 이름(설정의 키)별 기록. */
export type RelayHosts = Record<string, RelayHostRecord>;

/**
 * 제거 정리 기록의 항목 하나. 이 확장이 Remote-SSH 프록시 설정에 쓴 값이다.
 * 확장을 지우면 VS Code 가 다음 시작 때 제거 훅을 실행하고, 훅은 이 값과 똑같은 항목만 사용자 설정에서 지운다.
 */
export interface RelayCleanupEntry {
    /** VS Code 사용자 설정 폴더(`<사용자 데이터>/User`). 프로필 설정은 그 아래 `profiles/<id>/settings.json` 이다. */
    userDir: string;
    /** Remote-SSH 호스트 이름(설정의 키). */
    host: string;
    /** 쓴 프록시 주소. */
    url: string;
}

/** 확장 설치 폴더에 두는 제거 정리 기록. 제거 훅은 vscode API 와 globalState 를 읽을 수 없으므로 파일로 남긴다. */
export interface RelayCleanupRecord {
    entries: RelayCleanupEntry[];
}

/** 이 확장의 기록과 Remote-SSH 설정을 견준 결과. */
export type RelayConfigState = 'off' | 'on' | 'overridden';

/**
 * 이 창의 중계 상태.
 * - unsupported: Remote-SSH 창이 아니다.
 * - off: 켜지 않았다.
 * - overridden: 켰지만 사용자가 Remote-SSH 프록시 설정을 다른 값으로 바꿨다. 사용자 설정을 따른다.
 * - restart: 설정은 썼지만 원격 서버가 그 설정으로 시작하지 않았다. 원격 서버를 다시 시작해야 한다.
 * - connecting: 원격 확장에 붙는 중이다.
 * - on: 중계 중이다. 요청은 이 창(serving)이나 같은 호스트의 다른 창(standby)이 받는다.
 * - conflict: 다른 프로그램이나 다른 사용자가 그 포트를 쓴다. 다른 포트로 바꿔야 한다.
 * - error: 붙지 못했다.
 */
export type RelayState = 'unsupported' | 'off' | 'overridden' | 'restart' | 'connecting' | 'on' | 'conflict' | 'error';

export interface RelayStatus {
    state: RelayState;
    /** Remote-SSH 호스트 이름. unsupported 면 undefined. */
    host: string | undefined;
    port: number | undefined;
    /** 원격 프록시 상태(on 일 때). */
    proxy: RelayProxyState | undefined;
    /** 오류나 안내. */
    message: string | undefined;
    /** 켜기·끄기·다시 시작을 하는 중이다. */
    busy: boolean;
    /** 원격이 인터넷에 닿는 방식(꺼져 있을 때 확인한다). blocked 면 중계 켜기를 꼭 할 일로 본다. */
    internet: RelayInternet;
    /** 사용자가 이 호스트에서 중계를 쓰지 않기로 했다(끄거나 [Don't Use Relay]). blocked 여도 꼭 할 일로 보지 않는다. */
    declined: boolean;
    /** 사용자가 기본 목록에 더한 도메인(설정 그대로). */
    addedDomains: string[];
    /** 이 창에서 중계하는 동안 허용 목록 밖이라 원격에서 직접 연결했는데 닿지 못한 목적지. 먼저 생긴 것부터. */
    blocked: RelayBlocked[];
}

/** 허용 목록 밖이라 원격에서 직접 연결했는데 닿지 못한 목적지 하나. */
export interface RelayBlocked {
    host: string;
    port: number;
    /** 보여 줄 이름이자 허용 목록에 더할 항목(`호스트` 또는 `호스트:포트`). */
    domain: string;
    /** 허용 목록 항목으로 쓸 수 있는 이름이다(IPv6 주소 등은 아니다). */
    relayable: boolean;
}

/** 터널 입구 주소. */
export interface RelayEndpoint {
    host: string;
    port: number;
}
