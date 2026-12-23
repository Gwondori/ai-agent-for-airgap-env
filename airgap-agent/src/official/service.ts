/**
 * 공식 에이전트 확장 원격 설치 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 */

import { CLAUDE_CODE_EXTENSION_ID } from 'airgap-agent-common/claude-code';
import { CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';

import type { InstallRun, OfficialAgent, OfficialExtension, OfficialItem } from './model';

/** 원격에 설치를 돕는 공식 확장. 화면에 이 순서로 보인다. */
export const OFFICIAL_EXTENSIONS: readonly OfficialExtension[] = [
    { agent: 'claude', id: CLAUDE_CODE_EXTENSION_ID, name: 'Claude Code' },
    { agent: 'codex', id: CODEX_EXTENSION_ID, name: 'Codex' },
];

/** 에이전트의 공식 확장. */
export function officialExtension(agent: OfficialAgent): OfficialExtension | undefined {
    return OFFICIAL_EXTENSIONS.find((extension) => extension.agent === agent);
}

/** 원격에서 켜진 확장 목록에 있는 그 확장의 버전. 없으면 undefined. 확장 ID 는 대소문자를 구분하지 않는다. */
export function installedVersion(installed: readonly RemoteExtensionInfo[], id: string): string | undefined {
    const wanted = id.toLowerCase();
    return installed.find((info) => info.id.toLowerCase() === wanted)?.version;
}

/**
 * 원격 상태, 이 창의 설치 시도, 쓰지 않기로 한 확장 ID 로 공식 확장별 상태를 만든다.
 * 지금 설치되어 있으면 지난 실패는 보이지 않는다. 확장 ID 는 대소문자를 구분하지 않는다.
 */
export function officialItems(installed: readonly RemoteExtensionInfo[], runs: ReadonlyMap<OfficialAgent, InstallRun>, notUsed: readonly string[]): OfficialItem[] {
    const skipped = notUsed.map((id) => id.toLowerCase());
    return OFFICIAL_EXTENSIONS.map((extension) => {
        const run = runs.get(extension.agent);
        const version = installedVersion(installed, extension.id);
        return { ...extension, version, installing: run?.installing ?? false, error: version === undefined ? run?.error : undefined, notUsed: skipped.includes(extension.id.toLowerCase()) };
    });
}

/** 쓰지 않기로 한 확장 ID 목록에 더하거나(notUsed) 뺀다. 소문자로 남기고, 바뀌지 않으면 같은 목록을 돌려준다. */
export function withNotUsed(list: readonly string[], id: string, notUsed: boolean): readonly string[] {
    const key = id.toLowerCase();
    const has = list.some((item) => item.toLowerCase() === key);
    if (notUsed) {
        return has ? list : [...list, key];
    }
    return has ? list.filter((item) => item.toLowerCase() !== key) : list;
}
