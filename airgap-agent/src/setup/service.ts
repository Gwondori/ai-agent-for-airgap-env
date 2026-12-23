/**
 * 원격 확장 설치 로직. 순수 함수로만 구성하여 vscode 와 파일시스템 없이 테스트한다.
 *
 * 로컬 확장 패키지에는 원격 확장 VSIX 가 함께 들어 있다. 원격 창에서 원격 확장이 없거나 오래되었으면 그 VSIX 로 설치한다.
 */

import { REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteExtensionInfo, RemoteInventory, RemotePing } from 'airgap-agent-common/remote';

import type { BundledRemote } from './model';

const VERSION_SEPARATOR = '.';

/** 점으로 구분한 숫자 버전을 비교한다. a 가 작으면 음수, 같으면 0, 크면 양수. 숫자가 아닌 부분은 0 으로 본다. */
export function compareVersions(a: string, b: string): number {
    const left = a.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    const right = b.split(VERSION_SEPARATOR).map((part) => Number.parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const diff = (left[index] ?? 0) - (right[index] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * 원격 확장을 설치하거나 업데이트해야 하는지 확인한다. 설치되지 않았으면 installed 는 undefined.
 * 확장 버전을 올리지 않고 계약을 바꾼 빌드(개발 중)도 다시 설치하도록 계약 버전이 낮아도 설치한다.
 */
export function needsRemoteInstall(installed: RemotePing | undefined, bundled: string): boolean {
    return installed === undefined || compareVersions(installed.version, bundled) < 0 || installed.protocolVersion < REMOTE_PROTOCOL_VERSION;
}

function isExtensionInfo(value: unknown): value is RemoteExtensionInfo {
    const info = value as RemoteExtensionInfo | null;
    return typeof info === 'object' && info !== null && typeof info.id === 'string' && typeof info.version === 'string';
}

function extensionInfos(value: unknown): RemoteExtensionInfo[] {
    return Array.isArray(value) ? value.filter(isExtensionInfo) : [];
}

/** 확장 ID 별 상태 확인 응답을 검증한다. 형식이 다르면 undefined. */
export function parseInventory(raw: unknown): RemoteInventory | undefined {
    if (!isExtensionInfo(raw)) {
        return undefined;
    }
    const inventory = raw as Partial<RemoteInventory>;
    if (typeof inventory.protocolVersion !== 'number') {
        return undefined;
    }
    const conflicts = Array.isArray(inventory.conflicts) ? inventory.conflicts.filter((command): command is string => typeof command === 'string') : [];
    return { ...(inventory as RemoteInventory), duplicates: extensionInfos(inventory.duplicates), legacy: extensionInfos(inventory.legacy), conflicts, official: extensionInfos(inventory.official) };
}

/** 패키징 스크립트가 기록한 원격 확장 정보를 검증한다. 형식이 다르면 undefined. */
export function parseBundledRemote(raw: unknown): BundledRemote | undefined {
    const info = raw as { version?: unknown; id?: unknown } | null;
    return typeof info?.version === 'string' && typeof info.id === 'string' ? { version: info.version, id: info.id } : undefined;
}
