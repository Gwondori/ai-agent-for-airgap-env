/**
 * 원격 확장 설치 경계. 원격 창에서 원격 확장이 없거나 확장 패키지에 든 것보다 오래되었으면 설치한다.
 * 같은 원격에 ID 가 다른 원격 확장이 있으면 먼저 제거한다. 원격 확장은 이 제품의 일부이므로 묻지 않고 설치한다.
 */

import * as path from 'node:path';

import { logger } from 'airgap-agent-common/logger';
import { REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import type { RemoteInventory, RemotePing } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { uninstallExtension } from '../core/extensions';
import * as adapter from './adapter';
import type { BundledRemote } from './model';
import { needsRemoteInstall } from './service';

const RESOURCES_DIR = 'resources';
/** 확장 패키지 안의 원격 확장 VSIX 와 그 정보 파일. scripts/bundle.mjs 의 이름과 같아야 한다. */
const BUNDLED_REMOTE_VSIX = 'remote.vsix';
const BUNDLED_REMOTE_INFO = 'remote.json';
/** 원격 확장 호스트가 막 시작해 명령이 아직 등록되지 않은 경우를 위해 다시 확인하는 횟수와 간격. */
const PING_ATTEMPTS = 3;
const PING_RETRY_MS = 2000;
/** 원격 기능을 쓰기 전에 원격 확장을 기다리는 최대 시간. 원격 확장 설치(파일 전송 포함)가 끝나기를 기다린다. */
const REMOTE_READY_TIMEOUT_MS = 150_000;
const RELOAD_ACTION = 'Reload Window';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const MESSAGE_PREFIX = 'AI Agent for Airgap Env:';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 원격 확장 상태. inventory 는 확장 ID 로 물어본 결과이고, 없으면 공용 ping 결과만 있다. */
interface RemoteStatus {
    inventory?: RemoteInventory;
    ping?: RemotePing;
}

/** 원격 확장 상태를 한 번 확인한다. 확장 ID 로 먼저 묻고, 응답이 없으면 공용 ping 을 쓴다. */
async function probeRemote(extensionId: string): Promise<RemoteStatus> {
    const inventory = await adapter.inspectRemote(extensionId);
    if (inventory) {
        return { inventory, ping: inventory };
    }
    const ping = await adapter.pingRemote();
    return ping ? { ping } : {};
}

/** 원격 확장 상태를 확인한다. 원격 확장 호스트가 늦게 뜨는 경우를 위해 몇 번 다시 확인한다. */
async function remoteStatus(extensionId: string): Promise<RemoteStatus> {
    for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt++) {
        const status = await probeRemote(extensionId);
        if (status.ping) {
            return status;
        }
        if (attempt < PING_ATTEMPTS) {
            await delay(PING_RETRY_MS);
        }
    }
    return {};
}

/**
 * 같은 원격에 ID 가 다른 원격 확장이 있으면 제거한다. 제거를 시도했으면 true.
 * 중복된 확장들은 같은 공용 명령을 등록하므로, 먼저 등록한 쪽이 명령을 가로채 옛 버전으로 보이게 한다 (전환 전 방식에서 관측).
 * 남은 확장이 공용 명령을 등록하려면 창을 다시 열어야 하므로 다시 열기를 안내한다.
 */
async function removeDuplicateRemotes(inventory: RemoteInventory): Promise<boolean> {
    const log = logger();
    if (inventory.duplicates.length === 0) {
        return false;
    }
    const removed: string[] = [];
    for (const duplicate of inventory.duplicates) {
        try {
            await uninstallExtension(duplicate.id);
            removed.push(duplicate.id);
            log.info(`removed duplicate ${duplicate.id} ${duplicate.version} from the remote host (keeping ${inventory.id} ${inventory.version})`);
        } catch (err) {
            log.warn(`could not remove duplicate ${duplicate.id}: ${err}`);
        }
    }
    if (removed.length === 0) {
        void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} other copies of the remote extension (${inventory.duplicates.map((duplicate) => duplicate.id).join(', ')}) are installed on the remote host and could not be removed. Uninstall them from the Extensions view and reload the window.`);
        return true;
    }
    const choice = await vscode.window.showInformationMessage(`${MESSAGE_PREFIX} removed a duplicate remote extension (${removed.join(', ')}). Reload the window to finish.`, RELOAD_ACTION);
    if (choice === RELOAD_ACTION) {
        await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
    }
    return true;
}

/** 확장 패키지에 든 원격 확장 정보. 없으면 undefined. */
async function bundledRemote(context: vscode.ExtensionContext): Promise<BundledRemote | undefined> {
    return adapter.readBundledRemote(context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_INFO)));
}

/** 원격 창에서 원격 확장을 맞춘다. 중복 설치를 먼저 정리하고, 없거나 오래되었으면 확장 패키지에 든 VSIX 로 설치한다. */
export async function ensureRemoteExtension(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const vsix = context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_VSIX));
    const bundled = await bundledRemote(context);
    if (!bundled || !(await adapter.exists(vsix))) {
        log.warn('remote setup skipped: the remote extension is not bundled');
        return;
    }
    const status = await remoteStatus(bundled.id);
    if (status.inventory && status.inventory.legacy.length > 0) {
        // 옛 원격 확장은 명령 이름이 달라 충돌하지 않는다. 같은 원격 계정을 쓰는 다른 PC 가 아직 옛 방식을 쓸 수 있어 묻지 않고 지우지 않는다.
        // 정리는 마법사에서 확인을 받고 한다.
        log.info(`old remote extension still installed: ${status.inventory.legacy.map((item) => `${item.id} ${item.version}`).join(', ')}`);
    }
    if (status.inventory && (await removeDuplicateRemotes(status.inventory))) {
        return;
    }
    const installed = status.ping;
    if (!needsRemoteInstall(installed, bundled.version)) {
        log.info(`remote extension ${installed?.version} is up to date`);
        return;
    }
    log.info(`installing remote extension ${bundled.version} (installed: ${installed ? `${installed.version} protocol ${installed.protocolVersion}` : '<none>'})`);
    // 설치 완료 알림과, 실행 중인 이전 버전을 바꿔 다시 로드가 필요할 때의 알림은 VS Code 설치 명령이 띄운다.
    // VS Code 는 확장 설치를 차례로 처리하므로, 다른 확장 자동 업데이트가 멈춰 있으면 그 뒤에서 기다린다 (폐쇄망 원격에서 관측).
    // 이때 설치는 실패가 아니라 늦게 끝나므로 기다리라고 안내한다.
    try {
        await adapter.installVsix(vsix);
    } catch (err) {
        log.warn(`remote extension install is still pending: ${err}`);
        void vscode.window.showWarningMessage(`${MESSAGE_PREFIX} installing the remote extension is taking long. VS Code installs extensions one at a time and may be waiting for other extension updates. It usually finishes on its own; if it does not, reload the window.`);
        return;
    }
    const after = (await remoteStatus(bundled.id)).ping;
    log.info(needsRemoteInstall(after, bundled.version) ? `remote extension ${bundled.version} installed; reload the window to activate it (running: ${after?.version ?? '<none>'})` : `remote extension ${after?.version} is active`);
}

/**
 * 원격 확장 상태를 기다리지 않고 한 번 묻는다. 이 확장과 같은 계약 버전으로 응답하지 않으면 undefined.
 * 원격에서 바뀔 수 있는 것(공식 확장 설치 등)을 다시 확인할 때 쓴다.
 */
export async function currentInventory(context: vscode.ExtensionContext): Promise<RemoteInventory | undefined> {
    const id = (await bundledRemote(context))?.id;
    const inventory = id ? await adapter.inspectRemote(id) : undefined;
    return inventory && inventory.protocolVersion >= REMOTE_PROTOCOL_VERSION ? inventory : undefined;
}

/** 원격 확장 준비 결과. ready 가 아니면 reason 에 사용자에게 보여 줄 이유가 있다. inventory 는 확장 ID 로 물어 받은 마지막 상태다. */
export interface RemoteReadiness {
    ready: boolean;
    reason?: string;
    inventory?: RemoteInventory;
}

/**
 * 원격 확장이 이 확장과 같은 계약 버전으로 응답할 때까지 기다린다. 원격 기능(대화 기록 이전 등)을 쓰기 전에 부른다.
 * 창이 열릴 때 시작한 설치(ensureRemoteExtension)가 끝나기를 기다리는 것이므로 여기서 설치하지는 않는다.
 * 예전 버전이 실행 중이면 새 버전을 설치해도 창을 다시 열어야 바뀐다.
 */
export async function waitForRemoteExtension(context: vscode.ExtensionContext): Promise<RemoteReadiness> {
    const id = (await bundledRemote(context))?.id;
    const deadline = Date.now() + REMOTE_READY_TIMEOUT_MS;
    let last: RemotePing | undefined;
    for (;;) {
        const status: RemoteStatus = id ? await probeRemote(id) : { ping: await adapter.pingRemote() };
        last = status.ping ?? last;
        if (last && last.protocolVersion >= REMOTE_PROTOCOL_VERSION) {
            return { ready: true, inventory: status.inventory };
        }
        if (Date.now() >= deadline) {
            break;
        }
        await delay(PING_RETRY_MS);
    }
    logger().warn(`remote extension not ready (running: ${last ? `${last.version} protocol ${last.protocolVersion}` : '<none>'})`);
    return last ? { ready: false, reason: 'An older remote extension is still running on the remote host. Reload the window and try again.' } : { ready: false, reason: 'The remote extension is not installed on the remote host yet. Wait for the installation to finish, or reload the window, and try again.' };
}
