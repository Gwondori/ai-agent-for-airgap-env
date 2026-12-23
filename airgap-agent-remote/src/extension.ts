/**
 * AI Agent for Airgap Env 원격 확장 진입점. 원격 확장 호스트에서 실행되며 로컬 확장의 상태 확인, 대화 기록(Claude Code·Codex) 이전,
 * 옛 Airlock 원격 흔적 정리 요청을 처리한다.
 * 인터넷 중계의 원격 쪽(프록시와 터널 입구)도 맡는다. 원격 서버가 중계 설정으로 시작했으면 창이 열리자마자 프록시를 연다.
 */

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import { CODEX_INDEX_COMMAND, CODEX_LOCATION_COMMAND } from 'airgap-agent-common/codex';
import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import { initLogger, logger } from 'airgap-agent-common/logger';
import { RELAY_EVENTS_COMMAND, RELAY_PREPARE_COMMAND, RELAY_RESTART_SERVER_COMMAND, RELAY_START_COMMAND, RELAY_STATUS_COMMAND, RELAY_STOP_COMMAND } from 'airgap-agent-common/relay';
import { inventoryCommand, PING_COMMAND, REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { claudeLocation, setModifiedTimes } from './claude-code/controller';
import { codexIndex, codexLocation } from './codex/controller';
import { findDuplicates, findLegacy, findOfficial } from './inventory/service';
import { cleanLegacyRemoteData, legacyRemoteData } from './legacy/controller';
import { RelayServer } from './relay/controller';

export function activate(context: vscode.ExtensionContext): void {
    initLogger(context);
    const ping: RemotePing = { version: context.extension.packageJSON.version, protocolVersion: REMOTE_PROTOCOL_VERSION };
    logger().info(`remote extension ${ping.version} active platform=${process.platform}`);
    // 확장 ID 별 상태 확인 명령을 가장 먼저 등록한다. 다른 ID 의 원격 확장이 공용 명령을 먼저 가져가도
    // 로컬 확장이 이 명령으로 중복을 알아내 제거할 수 있다.
    const conflicts: string[] = [];
    const relay = new RelayServer(context.globalStorageUri.fsPath);
    context.subscriptions.push(relay);
    context.subscriptions.push(vscode.commands.registerCommand(inventoryCommand(context.extension.id), (): RemoteInventory => ({
        ...ping,
        id: context.extension.id,
        duplicates: findDuplicates(context.extension.id, vscode.extensions.all),
        legacy: findLegacy(vscode.extensions.all),
        conflicts: [...conflicts],
        official: findOfficial(vscode.extensions.all),
    })));
    const shared: [string, (...args: unknown[]) => unknown][] = [
        [PING_COMMAND, () => ping],
        [CLAUDE_LOCATION_COMMAND, (request) => claudeLocation(request)],
        [SET_MODIFIED_TIMES_COMMAND, (request) => setModifiedTimes(request)],
        [CODEX_LOCATION_COMMAND, () => codexLocation()],
        [CODEX_INDEX_COMMAND, (request) => codexIndex(request, ping.version)],
        [LEGACY_REMOTE_DATA_COMMAND, () => legacyRemoteData()],
        [CLEAN_LEGACY_REMOTE_DATA_COMMAND, () => cleanLegacyRemoteData()],
        [RELAY_PREPARE_COMMAND, (request) => relay.prepare(request)],
        [RELAY_STATUS_COMMAND, (request) => relay.status(request)],
        [RELAY_START_COMMAND, (request) => relay.start(request)],
        [RELAY_EVENTS_COMMAND, (request) => relay.events(request)],
        [RELAY_STOP_COMMAND, () => relay.stop()],
        [RELAY_RESTART_SERVER_COMMAND, () => relay.restartServer()],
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
    relay.init().catch((err) => logger().error(`relay: could not start: ${err}`));
}
