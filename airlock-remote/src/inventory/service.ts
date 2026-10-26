/**
 * 원격 확장 상태 확인 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 같은 원격에 ID 가 다른 airlock-remote 가 함께 설치되면(publisher 변경, 다른 빌드) 같은 공용 명령을 등록하고,
 * 먼저 등록한 쪽이 명령을 가로챈다. airlock 은 확장 ID 별 상태 확인 명령으로 중복을 알아내 제거한다.
 */

import { REMOTE_EXTENSION_NAME } from 'airlock-common/remote';
import type { RemoteExtensionInfo } from 'airlock-common/remote';

/** 확장 목록에서 확인에 쓰는 부분. vscode.Extension 과 같은 모양이다. */
export interface ExtensionEntry {
    id: string;
    packageJSON: { name?: unknown; version?: unknown };
}

/** 이름이 airlock-remote 이고 ID 가 자기와 다른 확장을 찾는다. 확장 ID 는 대소문자를 구분하지 않는다. */
export function findDuplicates(ownId: string, extensions: readonly ExtensionEntry[]): RemoteExtensionInfo[] {
    const own = ownId.toLowerCase();
    return extensions
        .filter((extension) => extension.packageJSON.name === REMOTE_EXTENSION_NAME && extension.id.toLowerCase() !== own)
        .map((extension) => ({ id: extension.id, version: typeof extension.packageJSON.version === 'string' ? extension.packageJSON.version : '' }));
}
