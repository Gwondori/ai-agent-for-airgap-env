/**
 * AI Agent for Airgap Env 진입점. 명령 등록과 순서만 정한다.
 *
 * 1) 옛 Airlock 확인: 옛 확장이 켜져 있으면 이 확장의 기능을 멈추고 제거를 요청한다. 남은 설정은 정리한다.
 * 2) 원격 창: 원격 확장을 설치·업데이트한다.
 */

import { initLogger, logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { LegacyGuard, REMOVE_LEGACY_COMMAND } from './legacy/controller';
import { ensureRemoteExtension } from './setup/controller';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    initLogger(context);
    logger().info(`activated version=${context.extension.packageJSON.version} remote=${vscode.env.remoteName ?? '<local>'}`);
    const guard = new LegacyGuard(context);
    context.subscriptions.push(guard, vscode.commands.registerCommand(REMOVE_LEGACY_COMMAND, () => guard.removeLegacyExtensions()));
    if (!(await guard.start())) {
        return;
    }
    if (vscode.env.remoteName) {
        // 원격 확장 설치는 파일 전송이 있으므로 활성화를 늦추지 않도록 기다리지 않는다.
        ensureRemoteExtension(context).catch((err) => logger().error(`remote setup failed: ${err}`));
    }
}
