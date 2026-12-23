/**
 * 원격 확장 상태 확인 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 같은 원격에 ID 가 다른 원격 확장이 함께 설치되면(publisher 변경, 다른 빌드) 같은 공용 명령을 등록하고,
 * 먼저 등록한 쪽이 명령을 가로챈다. 로컬 확장은 확장 ID 별 상태 확인 명령으로 중복을 알아내 제거한다.
 * 전환 전 방식의 원격 확장(airlock-remote)도 함께 알려 정리할 수 있게 한다.
 * 원격에 설치된 공식 에이전트 확장(Claude Code, Codex)도 알려, 로컬 확장이 없는 것의 설치를 도울 수 있게 한다.
 */

import { LEGACY_REMOTE_EXTENSION_NAME, OFFICIAL_EXTENSION_IDS, REMOTE_EXTENSION_NAME } from 'airgap-agent-common/remote';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

/** 확장 목록에서 확인에 쓰는 부분. vscode.Extension 과 같은 모양이다. */
export interface ExtensionEntry {
    id: string;
    packageJSON: { name?: unknown; version?: unknown };
}

/** 이름이 원격 확장과 같고 ID 가 자기와 다른 확장을 찾는다. 확장 ID 는 대소문자를 구분하지 않는다. */
export function findDuplicates(ownId: string, extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    const own = ownId.toLowerCase();
    return extensions.filter((extension) => extension.packageJSON.name === REMOTE_EXTENSION_NAME && extension.id.toLowerCase() !== own).map(toInfo);
}

/** 전환 전 방식의 원격 확장을 찾는다. */
export function findLegacy(extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    return extensions.filter((extension) => extension.packageJSON.name === LEGACY_REMOTE_EXTENSION_NAME).map(toInfo);
}

/** 공식 에이전트 확장을 찾는다. 확장 ID 는 대소문자를 구분하지 않는다. */
export function findOfficial(extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    const official = OFFICIAL_EXTENSION_IDS.map((id) => id.toLowerCase());
    return extensions.filter((extension) => official.includes(extension.id.toLowerCase())).map(toInfo);
}

function toInfo(extension: ExtensionEntry): RemoteExtensionInfo {
    return { id: extension.id, version: typeof extension.packageJSON.version === 'string' ? extension.packageJSON.version : '' };
}
