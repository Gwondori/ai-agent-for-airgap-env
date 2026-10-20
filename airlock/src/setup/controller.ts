/**
 * 설치·초기 설정 경계. 사용자가 airlock.vsix 만 설치하면 나머지를 airlock 이 처리한다.
 *
 * - 로컬 창: 확장에 든 wrapper 를 사용자 로컬 데이터 디렉터리(또는 airlock.storageRoot)의 airlock/bin 으로 복사하고
 *   claudeCode.claudeProcessWrapper 가 그 경로를 가리키게 한다. 확장 저장소는 airlock 을 제거할 때 지워지므로 쓰지 않는다.
 *   경로가 고정이므로 airlock 을 업데이트해도 설정은 바뀌지 않는다. 사용자 설정은 로컬 창에서만 쓴다.
 *   원격 창에서 machine 범위 설정을 쓰면 원격 설정으로 기록될 수 있고, 창의 설정 다시 읽기로 wrapper 설정이 가려지기 때문이다.
 * - airlock 창: 원격에 airlock-remote 가 없거나 확장에 든 것보다 오래되었으면 확장에 든 VSIX 로 원격에 설치한다.
 */

import * as os from 'node:os';
import * as path from 'node:path';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { storageRoot, storageRootOverride } from '../shadow/adapter';
import * as adapter from './adapter';
import { CLI_PATH_ENV, decideWrapperSetting, LOG_DIR_ENV, mergeEnvironmentVariables, needsRemoteInstall, wrapperBaseDir, wrapperFileName } from './service';

const BUNDLED_BIN_DIR = 'bin';
const RESOURCES_DIR = 'resources';
const BUNDLED_REMOTE_VSIX = 'airlock-remote.vsix';
const BUNDLED_REMOTE_INFO = 'airlock-remote.json';
const DEPLOYED_BIN_DIR = 'bin';
const LOGS_DIR = 'logs';
const WINDOWS_PLATFORM = 'win32';
const REPLACE_ACTION = 'Replace';
const KEEP_ACTION = 'Keep';
/** 원격 확장 호스트가 막 시작해 명령이 아직 등록되지 않은 경우를 위해 다시 확인하는 횟수와 간격. */
const PING_ATTEMPTS = 3;
const PING_RETRY_MS = 2000;

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * wrapper 를 배치하고 배치한 경로를 반환한다.
 * 기준 디렉터리에 쓸 수 없으면(NAC 등) 확장 저장소에 두고 경고한다. 확장 저장소는 airlock 을 제거할 때 지워지므로
 * 그 경우 airlock 을 제거하면 Claude Code 가 시작되지 않는다. 쓸 수 있는 airlock.storageRoot 를 지정하도록 안내한다.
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
        void vscode.window.showWarningMessage(`Airlock: could not place the wrapper in ${path.dirname(target)} (${err}). It was placed in the extension storage instead, which VS Code deletes when Airlock is uninstalled; Claude Code would then fail to start. Set airlock.storageRoot to a writable folder outside VS Code.`);
        return fallback;
    }
}

/**
 * 로컬 창에서 wrapper 를 배치하고 공식 확장 설정을 맞춘다.
 * 다른 사용자 wrapper 가 지정되어 있으면 바꾸기 전에 묻는다. 바꾸지 않아도 airlock 은 shadow 설정으로 로컬 툴을 막고 원격 툴을 제공한다.
 */
export async function ensureLocalSetup(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    if (vscode.env.remoteName) {
        return;
    }
    const source = context.asAbsolutePath(path.join(BUNDLED_BIN_DIR, wrapperFileName(process.platform)));
    if (!(await adapter.exists(source))) {
        log.warn(`setup skipped: no bundled wrapper at ${source}`);
        return;
    }
    const override = storageRootOverride();
    const base = wrapperBaseDir(override, process.platform, process.env, os.homedir());
    const target = await deployWithFallback(context, source, path.join(base, DEPLOYED_BIN_DIR, wrapperFileName(process.platform)));
    const current = adapter.userWrapperSetting();
    const decision = decideWrapperSetting(current, target, process.platform === WINDOWS_PLATFORM);
    if (decision.action === 'keep') {
        return;
    }
    if (decision.action === 'ask') {
        const choice = await vscode.window.showWarningMessage(`Airlock: claudeCode.claudeProcessWrapper is set to ${current}. Replace it with the Airlock wrapper? Without it Airlock still blocks local tools and provides remote tools, but cannot filter new built-in tools.`, REPLACE_ACTION, KEEP_ACTION);
        if (choice !== REPLACE_ACTION) {
            log.info(`setup: kept the existing wrapper ${current}`);
            return;
        }
    }
    // 로그는 wrapper 기본 위치(<로컬 데이터>/airlock/logs)를 쓰고, airlock.storageRoot 를 지정한 경우에만 그 아래로 바꾼다.
    const additions = override !== undefined ? [{ name: LOG_DIR_ENV, value: path.join(override, LOGS_DIR) }] : [];
    const migrated = decision.action === 'set' ? decision.migrateCliPath : undefined;
    if (migrated) {
        additions.push({ name: CLI_PATH_ENV, value: migrated });
    }
    const merged = mergeEnvironmentVariables(adapter.userEnvironmentSetting(), additions);
    if (merged.changed) {
        await adapter.writeUserEnvironmentSetting(merged.variables);
    }
    await adapter.writeUserWrapperSetting(target);
    log.info(`setup: claudeProcessWrapper ${current ?? '<unset>'} -> ${target}${migrated ? `, ${CLI_PATH_ENV}=${migrated}` : ''}`);
    void vscode.window.showInformationMessage(`Airlock: Claude Code now runs through the Airlock wrapper.${migrated ? ` Your Claude CLI (${migrated}) is kept via ${CLI_PATH_ENV}.` : ''} Sessions outside Airlock windows are not changed.`);
}

/** 원격의 airlock-remote 버전을 확인한다. 원격 확장 호스트가 늦게 뜨는 경우를 위해 몇 번 다시 확인한다. */
async function remoteVersion(): Promise<string | undefined> {
    for (let attempt = 1; attempt <= PING_ATTEMPTS; attempt++) {
        const ping = await adapter.pingRemote();
        if (ping) {
            return ping.version;
        }
        if (attempt < PING_ATTEMPTS) {
            await delay(PING_RETRY_MS);
        }
    }
    return undefined;
}

/** airlock 창에서 원격에 airlock-remote 를 설치하거나 업데이트한다. */
export async function ensureRemoteExtension(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const vsix = context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_VSIX));
    const bundled = await adapter.readBundledRemote(context.asAbsolutePath(path.join(RESOURCES_DIR, BUNDLED_REMOTE_INFO)));
    if (!bundled || !(await adapter.exists(vsix))) {
        log.warn('remote setup skipped: airlock-remote is not bundled');
        return;
    }
    const installed = await remoteVersion();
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
    const after = await remoteVersion();
    log.info(needsRemoteInstall(after, bundled.version) ? `airlock-remote ${bundled.version} installed; reload the window to activate it (running: ${after ?? '<none>'})` : `airlock-remote ${after} is active on the remote host`);
}
