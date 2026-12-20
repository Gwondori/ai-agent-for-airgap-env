/**
 * AI Agent for Airgap Env 원격 확장 진입점. 원격 확장 호스트에서 실행되며 로컬 확장의 상태 확인, 대화 기록(Claude Code·Codex) 이전,
 * 옛 Airlock 원격 흔적 정리 요청을 처리한다.
 * 인터넷 중계의 원격 쪽 등 원격 기능은 이 확장에 더한다.
 */

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import { CODEX_INDEX_COMMAND, CODEX_LOCATION_COMMAND } from 'airgap-agent-common/codex';
import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import { initLogger, logger } from 'airgap-agent-common/logger';
import { inventoryCommand, PING_COMMAND, REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { claudeLocation, setModifiedTimes } from './claude-code/controller';
import { codexIndex, codexLocation } from './codex/controller';
import { findDuplicates, findLegacy } from './inventory/service';
import { cleanLegacyRemoteData, legacyRemoteData } from './legacy/controller';

export function activate(context: vscode.ExtensionContext): void {
    initLogger(context);
    const ping: RemotePing = { version: context.extension.packageJSON.version, protocolVersion: REMOTE_PROTOCOL_VERSION };
    logger().info(`remote extension ${ping.version} active platform=${process.platform}`);
    // 확장 ID 별 상태 확인 명령을 가장 먼저 등록한다. 다른 ID 의 원격 확장이 공용 명령을 먼저 가져가도
    // 로컬 확장이 이 명령으로 중복을 알아내 제거할 수 있다.
    const conflicts: string[] = [];
    context.subscriptions.push(vscode.commands.registerCommand(inventoryCommand(context.extension.id), (): RemoteInventory => ({
        ...ping,
        id: context.extension.id,
        duplicates: findDuplicates(context.extension.id, vscode.extensions.all),
        legacy: findLegacy(vscode.extensions.all),
        conflicts: [...conflicts],
    })));
    const shared: [string, (...args: unknown[]) => unknown][] = [
        [PING_COMMAND, () => ping],
        [CLAUDE_LOCATION_COMMAND, (request) => claudeLocation(request)],
        [SET_MODIFIED_TIMES_COMMAND, (request) => setModifiedTimes(request)],
        [CODEX_LOCATION_COMMAND, () => codexLocation()],
        [CODEX_INDEX_COMMAND, (request) => codexIndex(request, ping.version)],
        [LEGACY_REMOTE_DATA_COMMAND, () => legacyRemoteData()],
        [CLEAN_LEGACY_REMOTE_DATA_COMMAND, () => cleanLegacyRemoteData()],
    ];
    // 공용 명령은 하나씩 등록한다. 다른 확장이 먼저 등록한 명령이 있어도 나머지와 상태 확인 명령은 동작해야 한다.
    for (const [command, handler] of shared) {
        try {
            context.subscriptions.push(vscode.commands.registerCommand(command, handler));
        } catch (err) {
            conflicts.push(command);
            logger().warn(`command ${command} is already registered by another extension: ${err}`);
        }
    }
}
