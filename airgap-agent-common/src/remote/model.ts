/**
 * 로컬 확장(UI)과 원격 확장(workspace) 사이의 공용 계약.
 *
 * 로컬 확장이 vscode.commands.executeCommand 로 원격 확장(원격 확장 호스트)을 호출한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

import { CLAUDE_CODE_EXTENSION_ID } from '../claude-code/model';
import { CODEX_EXTENSION_ID } from '../codex/cli';

/** 원격 확장이 등록하는 상태 확인 명령 ID. 로컬 확장이 설치 여부와 버전을 확인해 자동 설치·업데이트한다. */
export const PING_COMMAND = 'airgapAgentRemote.ping';

/**
 * 로컬 확장과 원격 확장 사이 계약의 버전. 계약이 바뀌면 올린다.
 * 2: Claude Code 대화 기록 이전 명령(airgap-agent-common/claude-code) 추가.
 * 3: 옛 Airlock 원격 데이터 조사·정리 명령(airgap-agent-common/legacy) 추가.
 * 4: Codex 대화 기록 이전 명령(airgap-agent-common/codex) 추가.
 * 5: Claude Code 위치 응답에 대화 보관 기간(ClaudeLocation.retention) 추가.
 * 6: 인터넷 중계 명령(airgap-agent-common/relay) 추가.
 * 7: 인터넷 중계 터널 규약 2(accepted·bye·데이터 틀). 터널은 로컬 쪽 닫힘을 원격에 전하지 않는다.
 * 8: 확장 ID 별 상태 확인 응답에 원격에 설치된 공식 확장(RemoteInventory.official) 추가.
 */
export const REMOTE_PROTOCOL_VERSION = 8;

/** 상태 확인 응답. */
export interface RemotePing {
    /** 원격 확장 버전. */
    version: string;
    /** 계약 버전(REMOTE_PROTOCOL_VERSION). */
    protocolVersion: number;
}

/**
 * 원격 확장 이름(publisher 제외). 같은 원격에 이 이름의 확장이 ID 를 달리해 둘 이상 있으면 중복 설치로 본다.
 * 중복된 확장들은 같은 공용 명령(ping 등)을 등록하므로 먼저 등록한 쪽이 명령을 가로챈다.
 */
export const REMOTE_EXTENSION_NAME = 'ai-agent-for-airgap-env-remote';

/** 전환 전 방식(Airlock)의 원격 확장 이름. 남아 있으면 정리 대상으로 알린다. */
export const LEGACY_REMOTE_EXTENSION_NAME = 'airlock-remote';

/** 원격 확장 호스트에서 실행되는 공식 에이전트 확장. 원격 확장이 설치 여부를 알리고, 로컬 확장이 마법사에서 설치를 돕는다. */
export const OFFICIAL_EXTENSION_IDS: readonly string[] = [CLAUDE_CODE_EXTENSION_ID, CODEX_EXTENSION_ID];

/** 확장 ID 별 상태 확인 명령 이름의 끝부분. */
const INVENTORY_COMMAND_SUFFIX = 'inventory';

/**
 * 확장 ID 별 상태 확인 명령 ID (`<확장 ID>.inventory`). 공용 명령과 달리 다른 ID 의 원격 확장과 겹치지 않으므로,
 * 중복 설치로 공용 명령을 빼앗겨도 로컬 확장이 원하는 확장에 직접 물어볼 수 있다. 원격 확장의 package.json 에도 선언되어 있어야 한다.
 */
export function inventoryCommand(extensionId: string): string {
    return `${extensionId}.${INVENTORY_COMMAND_SUFFIX}`;
}

/** 원격 확장 호스트에 있는 확장 하나. */
export interface RemoteExtensionInfo {
    id: string;
    version: string;
}

/** 확장 ID 별 상태 확인 응답. 공용 ping 과 같은 정보에 중복 설치, 옛 확장, 명령 충돌을 더한다. */
export interface RemoteInventory extends RemotePing {
    /** 응답한 확장 ID. */
    id: string;
    /** 같은 원격 확장 호스트에 있는 다른 ID 의 원격 확장. 로컬 확장이 제거한다. */
    duplicates: RemoteExtensionInfo[];
    /** 같은 원격 확장 호스트에 남아 있는 전환 전 방식의 원격 확장(airlock-remote). */
    legacy: RemoteExtensionInfo[];
    /** 다른 확장이 먼저 등록해 이 확장이 등록하지 못한 공용 명령. 중복을 제거하고 창을 다시 열면 없어진다. */
    conflicts: string[];
    /** 원격 확장 호스트에서 켜진 공식 에이전트 확장(OFFICIAL_EXTENSION_IDS). 꺼 둔 확장은 들어가지 않는다. 계약 버전 8 부터 있다. */
    official: RemoteExtensionInfo[];
}
