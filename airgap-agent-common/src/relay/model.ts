/**
 * 로컬 확장과 원격 확장 사이의 인터넷 중계 계약.
 *
 * 원격 서버는 Remote-SSH 호스트별 프록시 설정(`remote.SSH.httpProxy`·`remote.SSH.httpsProxy`)으로 `http://127.0.0.1:<포트>` 를
 * http_proxy·https_proxy 로 받아 시작한다. 원격 확장은 그 포트에서 프록시를 열고, 허용 목록의 도메인은 터널로 PC 에 넘기며
 * 나머지는 원격에서 직접 연결한다.
 *
 * 터널: 원격 확장이 127.0.0.1 의 임의 포트에서 터널 입구를 열고 vscode.env.asExternalUri 로 포트 전달을 만든다.
 * 포트 전달은 PC 에서 원격 쪽으로만 연결을 열 수 있으므로, 로컬 확장이 터널 입구로 연결 몇 개를 미리 열어 두고(연결 묶음)
 * 원격 프록시가 요청을 받을 때마다 그중 하나를 그 요청 전용으로 쓴다. 쓰인 연결은 로컬 확장이 새로 채운다.
 *
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다. 이 모듈은 vscode 에 의존하지 않는다.
 */

/** 중계에 쓸 고정 포트를 정해 원격에 기록하는 명령. 요청은 RelayPrepareRequest, 응답은 RelayPrepareResult 다. */
export const RELAY_PREPARE_COMMAND = 'airgapAgentRemote.relayPrepare';

/** 원격 서버의 중계 상태 확인 명령. 요청은 RelayStatusRequest, 응답은 RelayRemoteStatus 다. */
export const RELAY_STATUS_COMMAND = 'airgapAgentRemote.relayStatus';

/** 중계 시작(이미 시작했으면 허용 목록만 바꿈) 명령. 요청은 RelayStartRequest, 응답은 RelayStartResult 다. */
export const RELAY_START_COMMAND = 'airgapAgentRemote.relayStart';

/** 원격에서 생긴 일을 기다려 받는 명령(최대 RELAY_EVENTS_WAIT_MS). 요청은 RelayEventsRequest, 응답은 RelayEvents 다. */
export const RELAY_EVENTS_COMMAND = 'airgapAgentRemote.relayEvents';

/** 중계를 멈추고 원격 기록을 지우는 명령. 요청과 응답은 없다. */
export const RELAY_STOP_COMMAND = 'airgapAgentRemote.relayStop';

/**
 * 이 창의 원격 VS Code Server 를 끄는 명령. 응답은 RelayRestartResult 이고, 응답한 뒤 잠시 있다가 끈다.
 * 로컬 확장은 이어서 창을 다시 로드하고, Remote-SSH 가 새 프록시 설정으로 서버를 다시 시작한다.
 * Remote-SSH 의 서버 끄기 명령은 이 창을 로컬 창으로 바꾸거나 그 사용자의 모든 서버를 끄므로 쓰지 않는다.
 */
export const RELAY_RESTART_SERVER_COMMAND = 'airgapAgentRemote.relayRestartServer';

export interface RelayRestartResult {
    /** 끌 서버 프로세스 ID. */
    pid: number;
}

/** relayEvents 가 새 일이 없을 때 기다리는 최대 시간. 명령 호출이 너무 오래 걸리지 않도록 짧게 둔다. */
export const RELAY_EVENTS_WAIT_MS = 25_000;

export interface RelayPrepareRequest {
    /** true 면 기록한 포트를 버리고 다른 포트를 고른다(다른 프로그램이 그 포트를 쓸 때). false 면 기록한 포트가 있으면 그대로 쓴다. */
    renew: boolean;
}

export interface RelayPrepareResult {
    /** 원격 127.0.0.1 에서 프록시가 쓸 포트. 원격 확장 저장소에 기록해 서버가 다시 시작해도 같은 포트를 쓴다. */
    port: number;
}

/**
 * 원격 프록시 상태.
 * - serving: 이 확장 호스트가 포트를 열어 요청을 받는다.
 * - standby: 같은 사용자의 다른 창(확장 호스트)이 포트를 열었다. 그 창이 닫히면 이어받는다.
 * - conflict: 다른 프로그램이나 다른 사용자가 포트를 쓴다. 다른 포트로 다시 켜야 한다.
 * - stopped: 열지 않았다.
 */
export type RelayProxyState = 'serving' | 'standby' | 'conflict' | 'stopped';

/** 연결 목적지. */
export interface RelayTarget {
    host: string;
    port: number;
}

/** relayStatus 가 한 번에 확인하는 목적지 수의 상한. */
export const RELAY_PROBE_MAX_TARGETS = 4;

export interface RelayStatusRequest {
    /** 원격에서 직접 연결해 볼 목적지(최대 RELAY_PROBE_MAX_TARGETS). 비면 확인하지 않고 internet 은 unknown 이다. */
    probe: RelayTarget[];
}

/**
 * 원격 서버가 인터넷에 어떻게 닿는지.
 * - direct: 확인한 목적지 중 하나 이상에 원격에서 직접 연결했다.
 * - blocked: 확인한 목적지 모두에 직접 연결하지 못했다. 폐쇄망으로 본다.
 * - proxy: 원격 서버가 이 중계가 아닌 다른 프록시를 받아 시작했다. 직접 연결은 확인하지 않는다.
 * - unknown: 확인하지 않았다.
 */
export type RelayInternet = 'direct' | 'blocked' | 'proxy' | 'unknown';

export interface RelayRemoteStatus {
    /** 원격 서버가 받은 https_proxy(없으면 http_proxy) 값. 대소문자 이름을 모두 본다. */
    envProxy: string | undefined;
    /** envProxy 가 `http://127.0.0.1:<포트>` 꼴이면 그 포트. */
    envPort: number | undefined;
    /** relayPrepare 로 기록한 포트. */
    recordedPort: number | undefined;
    proxy: RelayProxyState;
    /** 터널로 넘길 수 있는 대기 연결 수. */
    idleConnections: number;
    internet: RelayInternet;
}

export interface RelayStartRequest {
    /** 켤 때 정한 포트. 원격 서버가 이 포트로 시작하지 않았으면 시작하지 않는다(서버를 다시 시작해야 함). */
    port: number;
    /** 터널로 넘길 도메인 규칙(RelayRules 참고). */
    allowedDomains: string[];
}

export interface RelayStartResult {
    /** 로컬 확장이 연결할 터널 입구(asExternalUri 결과, `http://localhost:<포트>/` 꼴). */
    endpoint: string;
    /** 터널 연결마다 처음 보내는 비밀 값. */
    token: string;
    proxy: RelayProxyState;
}

export interface RelayEventsRequest {
    /** 이미 받은 마지막 일의 번호. 처음에는 0. */
    after: number;
}

/**
 * 원격에서 생긴 일.
 * - directFailed: 허용 목록 밖이라 원격에서 직접 연결했는데 실패했다.
 * - relayFailed: 허용 목록의 도메인을 터널로 넘겼는데 PC 가 연결하지 못했거나 터널이 없었다.
 * - proxyState: 프록시 상태가 바뀌었다.
 */
export type RelayEvent =
    | { kind: 'directFailed'; host: string; port: number; reason: string }
    | { kind: 'relayFailed'; host: string; port: number; reason: string }
    | { kind: 'proxyState'; proxy: RelayProxyState };

export interface RelayEvents {
    /** 다음 요청의 after 로 쓸 번호. */
    next: number;
    events: RelayEvent[];
}

/**
 * 터널 연결 위의 제어 메시지. 한 줄에 JSON 하나(끝은 `\n`)다. 연결을 여는 쪽은 로컬 확장이다.
 * 1. 로컬 → 원격: RelayHello. 원격은 토큰이 맞으면 RelayReady 로 답하고, 아니면 연결을 끊는다.
 * 2. 원격 → 로컬: RelayOpen(요청이 생겼을 때). 로컬은 바로 RelayAccepted 로 받았음을 알리고(허용 목록 밖이면 opened false),
 *    목적지에 연결한 뒤 RelayOpened 로 답한다. 원격은 RelayAccepted 가 오지 않으면 그 연결이 끊긴 것으로 보고 다른 연결을 쓴다.
 * 3. opened 가 true 면 그 뒤로는 양쪽 모두 데이터 틀(RelayFrame)로 주고받는다. false 면 원격이 연결을 닫는다.
 * 4. 놀던 연결을 정리할 때 로컬은 RelayBye 를 보내고 원격이 닫기를 기다린다.
 *
 * VS Code 포트 전달 터널은 로컬 쪽에서 닫은 것을 원격에 전하지 않고, 닫기 직전에 보낸 바이트도 잃을 수 있다
 * (2026-12-23, Remote-SSH, 원격 쪽 닫힘은 로컬에 전해짐). 그래서 끝남은 틀로 알리고, 터널 연결은 원격만 닫는다.
 */
export interface RelayHello {
    hello: number;
    token: string;
}

export interface RelayReady {
    ready: true;
}

export interface RelayOpen {
    open: { host: string; port: number };
}

export interface RelayAccepted {
    accepted: true;
}

export interface RelayOpened {
    opened: boolean;
    /** opened 가 false 일 때 이유. */
    error?: string;
}

export interface RelayBye {
    bye: true;
}

/**
 * 연결이 열린 뒤 주고받는 데이터 틀. 머리는 종류 1바이트와 길이 4바이트(big-endian)이고, data 만 그 길이의 내용이 뒤따른다.
 * - data: 목적지(또는 클라이언트)에서 받은 바이트.
 * - end: 보내는 쪽에서 더 보낼 데이터가 없다. 양쪽이 모두 end 를 보내면 끝난다.
 * - reset: 보내는 쪽 소켓이 오류로 닫혔다. 받은 쪽은 자기 소켓을 바로 닫는다.
 */
export type RelayFrame = { kind: 'data'; payload: Uint8Array } | { kind: 'end' } | { kind: 'reset' };

export type RelayFrameKind = RelayFrame['kind'];

/** 틀 머리 길이(바이트). */
export const RELAY_FRAME_HEADER_BYTES = 5;

/** 틀 하나의 최대 내용 길이(바이트). 넘는 길이를 받으면 규약 위반으로 본다. */
export const RELAY_MAX_FRAME_BYTES = 4 * 1024 * 1024;

/** RelayHello.hello 값. 메시지 꼴이 바뀌면 올린다(2: accepted·bye·데이터 틀). */
export const RELAY_WIRE_VERSION = 2;

/** 제어 메시지 한 줄의 최대 길이(바이트). 넘으면 연결을 끊는다. */
export const RELAY_MAX_LINE_BYTES = 4096;
