/**
 * airlock 과 airlock-remote 사이의 공용 계약. 에이전트(Claude Code, Codex)와 무관한 원격 확장 상태 확인을 둔다.
 *
 * airlock(UI 확장 호스트)이 vscode.commands.executeCommand 로 airlock-remote(원격 확장 호스트)를 호출한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

/** airlock-remote 가 등록하는 상태 확인 명령 ID. airlock 이 설치 여부와 버전을 확인해 자동 설치·업데이트한다. */
export const PING_COMMAND = 'airlock-remote.ping';

/** 상태 확인 응답. */
export interface RemotePing {
    /** airlock-remote 확장 버전. */
    version: string;
    /** Claude Code 명령 실행 계약(claude-code/exec) 버전. */
    protocolVersion: number;
    /** Codex 계약(codex) 버전. Codex 를 지원하지 않는 이전 airlock-remote 에는 없다. */
    codexProtocolVersion?: number;
}

/**
 * airlock-remote 확장 이름(publisher 제외). 같은 원격에 이 이름의 확장이 ID 를 달리해 둘 이상 있으면 중복 설치로 본다.
 * 중복된 확장들은 같은 공용 명령(ping, exec 등)을 등록하므로 먼저 등록한 쪽이 명령을 가로챈다.
 */
export const REMOTE_EXTENSION_NAME = 'airlock-remote';

/** 확장 ID 별 상태 확인 명령 이름의 끝부분. */
const INVENTORY_COMMAND_SUFFIX = 'inventory';

/**
 * 확장 ID 별 상태 확인 명령 ID (`<확장 ID>.inventory`). 공용 명령과 달리 다른 ID 의 airlock-remote 와 겹치지 않으므로,
 * 중복 설치로 공용 명령을 빼앗겨도 airlock 이 원하는 확장에 직접 물어볼 수 있다. 각 확장의 package.json 에도 선언되어 있어야 한다.
 */
export function inventoryCommand(extensionId: string): string {
    return `${extensionId}.${INVENTORY_COMMAND_SUFFIX}`;
}

/** 원격 확장 호스트에 있는 airlock-remote 하나. */
export interface RemoteExtensionInfo {
    id: string;
    version: string;
}

/** 확장 ID 별 상태 확인 응답. 공용 ping 과 같은 정보에 중복 설치와 명령 충돌을 더한다. */
export interface RemoteInventory extends RemotePing {
    /** 응답한 확장 ID. */
    id: string;
    /** 같은 원격 확장 호스트에 있는 다른 ID 의 airlock-remote. airlock 이 제거한다. */
    duplicates: RemoteExtensionInfo[];
    /** 다른 확장이 먼저 등록해 이 확장이 등록하지 못한 공용 명령. 중복을 제거하고 창을 다시 열면 없어진다. */
    conflicts: string[];
}
