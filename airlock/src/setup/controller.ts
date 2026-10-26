/**
 * 설치·초기 설정 경계. 사용자가 airlock.vsix 만 설치하면 나머지를 airlock 이 처리한다.
 *
 * - wrapper 배치: 확장에 든 wrapper 를 사용자 로컬 데이터 디렉터리(또는 airlock.storageRoot)의 airlock/bin 으로 복사한다.
 *   확장 저장소는 airlock 을 제거할 때 지워지므로 쓰지 않는다. 경로가 고정이므로 airlock 을 업데이트해도 공식 확장 설정은 바뀌지 않는다.
 *   공식 확장 설정을 맞추는 일은 각 에이전트 폴더의 setup 도메인이 한다. 원격 창에서는 설정이 가리키는 wrapper 만 새 것으로 바꾼다.
 * - airlock 창: 원격에 airlock-remote 가 없거나 확장에 든 것보다 오래되었으면 확장에 든 VSIX 로 원격에 설치한다.
 */

import * as os from 'node:os';
import * as path from 'node:path';

import { logger } from 'airlock-common/logger';
import type { RemoteInventory, RemotePing } from 'airlock-common/remote';
import * as vscode from 'vscode';

import { storageRoot, storageRootOverride } from '../shadow/adapter';
import * as adapter from './adapter';
import type { BundledRemote, WrapperSetting } from './model';
import { deployedWrapperPath, executableFileName, needsRemoteInstall, wrapperBaseDir } from './service';

const BUNDLED_BIN_DIR = 'bin';
const RESOURCES_DIR = 'resources';
const BUNDLED_REMOTE_VSIX = 'airlock-remote.vsix';
const BUNDLED_REMOTE_INFO = 'airlock-remote.json';
const DEPLOYED_BIN_DIR = 'bin';
/** 원격 확장 호스트가 막 시작해 명령이 아직 등록되지 않은 경우를 위해 다시 확인하는 횟수와 간격. */
const PING_ATTEMPTS = 3;
const PING_RETRY_MS = 2000;
const RELOAD_ACTION = 'Reload Window';
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * wrapper 를 배치하고 배치한 경로를 반환한다.
 * 기준 디렉터리에 쓸 수 없으면(NAC 등) 확장 저장소에 두고 경고한다. 확장 저장소는 airlock 을 제거할 때 지워지므로
 * 그 경우 airlock 을 제거하면 에이전트가 시작되지 않는다. 쓸 수 있는 airlock.storageRoot 를 지정하도록 안내한다.
 */
async function deployWithFallback(context: vscode.ExtensionContext, source: string, target: string): Promise<string> {
    const log = logger();
    try {
        if (await adapter.deployWrapper(source, target)) {
            log.info(`wrapper deployed to ${target}`);
        }
        return target;
    } catch (err) {
        const fallback = path.join(storageRoot(context).fsPath, DEPLOYED_BIN_DIR, path.basename(target));
        log.warn(`wrapper could not be placed in ${target}: ${err}; using ${fallback}`);
        await adapter.deployWrapper(source, fallback);
        void vscode.window.showWarningMessage(`Airlock: could not place the wrapper in ${path.dirname(target)} (${err}). It was placed in the extension storage instead, which VS Code deletes when Airlock is uninstalled; Claude Code or Codex would then fail to start. Set airlock.storageRoot to a writable folder outside VS Code.`);
        return fallback;
    }
}

/**
 * 확장에 든 wrapper(실행 파일 이름 stem)를 고정 위치에 배치하고 그 경로를 반환한다.
 * 로컬 창에서만 배치한다. 원격 창이거나 확장에 wrapper 가 없으면 undefined 를 반환한다.
 */
export async function deployBundledWrapper(context: vscode.ExtensionContext, stem: string): Promise<string | undefined> {
    if (vscode.env.remoteName) {
        return undefined;
    }
    const fileName = executableFileName(stem, process.platform);
    const source = context.asAbsolutePath(path.join(BUNDLED_BIN_DIR, fileName));
    if (!(await adapter.exists(source))) {
        logger().warn(`setup skipped: no bundled wrapper at ${source}`);
        return undefined;
    }
    const base = wrapperBaseDir(storageRootOverride(), process.platform, process.env, os.homedir());
    return deployWithFallback(context, source, path.join(base, DEPLOYED_BIN_DIR, fileName));
}

/**
 * 원격 창에서 공식 확장 설정이 가리키는 airlock wrapper 를 확장에 든 것으로 바꾼다. 하나라도 바꿨으면 true 를 반환한다.
 * airlock 을 업데이트한 뒤 airlock 창만 열어도 새 wrapper 가 실행되게 하려는 것이다. 바꾸지 않으면 로컬 창을 열 때까지 이전 wrapper 가 남는다.
 * 위치와 설정은 로컬 창에서만 정한다. airlock.storageRoot 같은 machine 범위 설정은 원격 창에서 로컬 값과 다를 수 있다.
 * 실행 중인 wrapper 는 이름을 바꿔 비켜 두므로 진행 중인 세션은 이전 wrapper 로 계속 실행된다.
 */
export async function refreshDeployedWrappers(context: vscode.ExtensionContext, wrappers: readonly WrapperSetting[]): Promise<boolean> {
    const log = logger();
    let refreshed = false;
    for (const wrapper of wrappers) {
        const target = deployedWrapperPath(wrapper.current, wrapper.stem, process.platform);
        const source = context.asAbsolutePath(path.join(BUNDLED_BIN_DIR, executableFileName(wrapper.stem, process.platform)));
        if (target === undefined || !(await adapter.exists(target)) || !(await adapter.exists(source))) {
            continue;
        }
        try {
            if (await adapter.deployWrapper(source, target)) {
                log.info(`wrapper refreshed at ${target}`);
                refreshed = true;
            }
        } catch (err) {
            log.warn(`wrapper at ${target} was not refreshed: ${err}`);
        }
    }
    return refreshed;
}

/** 원격 airlock-remote 상태. inventory 는 확장 ID 로 물어본 결과이고, 없으면 공용 ping 결과만 있다. */
interface RemoteStatus {
    inventory?: RemoteInventory;
    ping?: RemotePing;
}

/**
 * 원격 airlock-remote 상태를 확인한다. 원격 확장 호스트가 늦게 뜨는 경우를 위해 몇 번 다시 확인한다.
 * 확장 ID 로 먼저 물어본다. 공용 ping 은 ID 가 다른 airlock-remote 가 가로챌 수 있어, 그 확장이 없을 때만 쓴다.
 */
async function remoteStatus(extensionId: string | undefined): Promise<RemoteStatus> {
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

/** 원격 airlock-remote 상태를 한 번 확인한다. 확장 ID 로 먼저 묻고, 응답이 없으면 공용 ping 을 쓴다. */
async function probeRemote(extensionId: string | undefined): Promise<RemoteStatus> {
    const inventory = extensionId !== undefined ? await adapter.inspectRemote(extensionId) : undefined;
    if (inventory) {
        return { inventory, ping: inventory };
    }
    const ping = await adapter.pingRemote();
    return ping ? { ping } : {};
}

/** 확장에 든 airlock-remote 정보. 없으면 undefined. */
async function bundledRemote(context: vscode.ExtensionContext): Promise<BundledRemote | undefined> {
    return adapter.readBundledRemote(context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_INFO)));
}

/**
 * 원격 airlock-remote 상태를 한 번 확인한다. 확장에 든 것과 같은 ID 의 확장이 있으면 그 응답을 쓴다.
 * 다시 확인하는 일은 호출하는 쪽이 정한다.
 */
export async function currentRemotePing(context: vscode.ExtensionContext): Promise<RemotePing | undefined> {
    return (await probeRemote((await bundledRemote(context))?.id)).ping;
}

/**
 * 같은 원격에 ID 가 다른 airlock-remote 가 있으면 제거한다. 제거했으면 true.
 * 중복된 확장들은 같은 공용 명령을 등록하므로, 먼저 등록한 쪽(예: 이전 publisher 로 설치된 확장)이 명령을 가로채
 * airlock 이 옛 버전으로 보고 설치를 되풀이하거나 Codex 를 지원하지 않는다고 판단했다 (관측).
 * 내려간 확장 대신 남은 확장이 공용 명령을 등록하려면 창을 다시 열어야 하므로 다시 열기를 안내한다.
 */
async function removeDuplicateRemotes(inventory: RemoteInventory): Promise<boolean> {
    const log = logger();
    if (inventory.duplicates.length === 0) {
        return false;
    }
    const removed: string[] = [];
    for (const duplicate of inventory.duplicates) {
        try {
            await adapter.uninstallExtension(duplicate.id);
            removed.push(duplicate.id);
            log.info(`removed duplicate ${duplicate.id} ${duplicate.version} from the remote host (keeping ${inventory.id} ${inventory.version})`);
        } catch (err) {
            log.warn(`could not remove duplicate ${duplicate.id}: ${err}`);
        }
    }
    if (removed.length === 0) {
        void vscode.window.showWarningMessage(`Airlock: other Airlock Remote extensions (${inventory.duplicates.map((duplicate) => duplicate.id).join(', ')}) are installed on the remote host and could not be removed. Uninstall them from the Extensions view and reload the window.`);
        return true;
    }
    const choice = await vscode.window.showInformationMessage(`Airlock: removed a duplicate Airlock Remote (${removed.join(', ')}) from the remote host. Reload the window to finish.`, RELOAD_ACTION);
    if (choice === RELOAD_ACTION) {
        await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
    }
    return true;
}

/**
 * airlock 창에서 원격 airlock-remote 를 맞춘다. 같은 원격에 ID 가 다른 airlock-remote 가 있으면 먼저 제거하고,
 * 없거나 확장에 든 것보다 오래되었으면 확장에 든 VSIX 로 설치한다.
 */
export async function ensureRemoteExtension(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const vsix = context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_VSIX));
    const bundled = await bundledRemote(context);
    if (!bundled || !(await adapter.exists(vsix))) {
        log.warn('remote setup skipped: airlock-remote is not bundled');
        return;
    }
    const status = await remoteStatus(bundled.id);
    if (status.inventory && (await removeDuplicateRemotes(status.inventory))) {
        return;
    }
    const installed = status.ping?.version;
    if (!needsRemoteInstall(installed, bundled.version)) {
        log.info(`airlock-remote ${installed} is up to date on the remote host`);
        return;
    }
    log.info(`installing airlock-remote ${bundled.version} on the remote host (installed: ${installed ?? '<none>'})`);
    // 설치 완료 알림과, 실행 중인 이전 버전을 바꿔 다시 로드가 필요할 때의 알림은 VS Code 설치 명령이 띄운다.
    // VS Code 는 확장 설치를 차례로 처리하므로, 다른 확장 자동 업데이트가 멈춰 있으면 그 뒤에서 기다린다 (폐쇄망 원격에서 관측).
    // 이때 설치는 실패가 아니라 늦게 끝나므로 기다리라고 안내한다.
    try {
        await adapter.installVsix(vsix);
    } catch (err) {
        log.warn(`airlock-remote install is still pending: ${err}`);
        void vscode.window.showWarningMessage('Airlock: installing Airlock Remote on the remote host is taking long. VS Code installs extensions one at a time and may be waiting for other extension updates. It usually finishes on its own; if remote tools stay unavailable, reload the window.');
        return;
    }
    const after = (await remoteStatus(bundled.id)).ping?.version;
    log.info(needsRemoteInstall(after, bundled.version) ? `airlock-remote ${bundled.version} installed; reload the window to activate it (running: ${after ?? '<none>'})` : `airlock-remote ${after} is active on the remote host`);
}
