/**
 * AI Agent for Airgap Env 진입점. 명령 등록과 순서만 정한다.
 *
 * 원격 창에서만 동작한다. 로컬 창에서는 명령 안내 외에 아무 일도 하지 않는다.
 * 1) 옛 Airlock 확인: 옛 확장이 켜져 있으면 이 확장의 기능을 멈춘다. 남은 설정은 정리한다.
 * 2) 처음 실행 마법사: 옛 확장 제거, 창 다시 열기, PC 에 남은 대화 기록(Claude Code·Codex) 옮기기를 안내한다. 옛 확장이 있어도 실행한다.
 * 3) 원격 확장을 설치·업데이트한다.
 * 4) 인터넷 중계: 이 창의 Remote-SSH 호스트에서 켜져 있으면 원격 확장에 붙어 허용한 도메인을 이 PC 로 넘긴다.
 * 5) 공식 확장(Claude Code, Codex)이 원격에 없으면 마법사에서 설치를 돕는다(사용자가 누를 때만).
 * 중계를 켠 호스트는 로컬 창에서도 제거 정리 기록에 남긴다. 확장을 지우면 제거 훅(uninstall.ts)이 그 프록시 설정을 지운다.
 */

import * as path from 'node:path';

import { initLogger, logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { ClaudeMigration } from './claude-code/migration/controller';
import { CodexMigration } from './codex/migration/controller';
import { LegacyGuard } from './legacy/controller';
import { OfficialExtensions } from './official/controller';
import { updateCleanupRecord } from './relay/adapter';
import { RelayController } from './relay/controller';
import { ensureRemoteExtension } from './setup/controller';
import { OPEN_SETUP_COMMAND, SetupWizard } from './wizard/controller';

const LOCAL_WINDOW_MESSAGE = 'Airgap Agent works in remote windows. Open a remote folder (for example with Remote-SSH) and run this command there.';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logger().info(`activated version=${context.extension.packageJSON.version} remote=${vscode.env.remoteName ?? '<local>'}`);
    void updateCleanupRecord(context);
    if (!vscode.env.remoteName) {
        context.subscriptions.push(vscode.commands.registerCommand(OPEN_SETUP_COMMAND, () => vscode.window.showInformationMessage(LOCAL_WINDOW_MESSAGE)));
        return;
    }
    const legacy = new LegacyGuard(context);
    const sessions = () => legacy.savedSessions();
    const migration = new ClaudeMigration(context.globalStorageUri.fsPath, sessions);
    const codexMigration = new CodexMigration(context.globalStorageUri.fsPath, sessions, { extensionsDir: path.dirname(context.extensionPath), clientVersion: context.extension.packageJSON.version });
    const relay = new RelayController(context);
    const official = new OfficialExtensions(context);
    const wizard = new SetupWizard(context, legacy, migration, codexMigration, relay, official);
    context.subscriptions.push(legacy, relay, official, wizard, vscode.commands.registerCommand(OPEN_SETUP_COMMAND, () => wizard.open()));
    const ready = await legacy.start();
    // 마법사는 로컬 대화 기록을 훑으므로 활성화를 늦추지 않도록 기다리지 않는다.
    wizard.start().catch((err) => logger().error(`setup wizard failed: ${err}`));
    if (!ready) {
        return;
    }
    // 원격 확장 설치는 파일 전송이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
    ensureRemoteExtension(context).catch((err) => logger().error(`remote setup failed: ${err}`));
    // 중계는 원격 확장이 준비되기를 스스로 기다린다. 옛 Airlock 이 있으면 켜지 않는다.
    relay.start();
}
