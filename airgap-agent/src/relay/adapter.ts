/**
 * 인터넷 중계(로컬 쪽) vscode 어댑터. Remote-SSH 프록시 설정, 허용 목록 설정, 켠 호스트 기록과 제거 정리 기록, 원격 확장 명령,
 * 원격 서버 다시 시작을 다룬다.
 */

import { logger } from 'airgap-agent-common/logger';
import { RELAY_EVENTS_COMMAND, RELAY_PREPARE_COMMAND, RELAY_RESTART_SERVER_COMMAND, RELAY_START_COMMAND, RELAY_STATUS_COMMAND, RELAY_STOP_COMMAND } from 'airgap-agent-common/relay';
import type { RelayEvents, RelayPrepareResult, RelayRemoteStatus, RelayStartResult, RelayTarget } from 'airgap-agent-common/relay';
import * as vscode from 'vscode';

import { REMOTE_SCHEME } from '../core/remote';
import { syncGlobalState } from '../core/sync';
import type { RelayHosts } from './model';
import { isSetupReopenRequest, parseEvents, parsePrepareResult, parseRelayHosts, parseRemoteStatus, parseStartResult, SSH_HTTP_PROXY_KEY, SSH_HTTPS_PROXY_KEY, SSH_SECTION, userDirFromGlobalStorage } from './service';
import { recordCleanupEntries } from './uninstall';

export { SSH_HTTP_PROXY_SETTING, SSH_HTTPS_PROXY_SETTING } from './service';
/** 사용자가 더하는 허용 목록 설정. package.json 의 contributes.configuration 과 맞춘다. */
export const RELAY_SECTION = 'airgapAgent.relay';
const ADDITIONAL_DOMAINS_KEY = 'additionalDomains';
export const ADDITIONAL_DOMAINS_SETTING = `${RELAY_SECTION}.${ADDITIONAL_DOMAINS_KEY}`;
/** 켠 호스트 기록, 중계를 쓰지 않기로 한 호스트(둘 다 설정 동기화), 알린 도메인, 알림 끄기. */
const HOSTS_STATE = 'airgapAgent.relay.hosts';
const DECLINED_STATE = 'airgapAgent.relay.declined';
const NOTIFIED_STATE = 'airgapAgent.relay.notified';
const QUIET_STATE = 'airgapAgent.relay.quiet';
/** 원격 서버를 다시 시작한 뒤 마법사를 다시 열어 달라는 요청({ host, at }). */
const REOPEN_STATE = 'airgapAgent.relay.reopenSetup';
/** 남겨 둘 알린 도메인 수. */
const MAX_NOTIFIED = 500;
/** 원격 서버가 꺼지기를 기다렸다가 창을 다시 로드한다. 원격 확장은 응답하고 0.5초 뒤에 끈다. */
const SERVER_STOP_WAIT_MS = 2000;
const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';
const OPEN_SETTINGS_COMMAND = 'workbench.action.openSettings';

/** 이 창의 원격 authority. 원격 폴더나 원격 워크스페이스 파일로 알아낸다. 폴더를 열지 않은 창이면 undefined. */
export function windowAuthority(): string | undefined {
    const folder = (vscode.workspace.workspaceFolders ?? []).find((item) => item.uri.scheme === REMOTE_SCHEME);
    if (folder) {
        return folder.uri.authority;
    }
    const file = vscode.workspace.workspaceFile;
    return file?.scheme === REMOTE_SCHEME ? file.authority : undefined;
}

export function onDidChangeWindowFolders(listener: () => void): vscode.Disposable {
    return vscode.workspace.onDidChangeWorkspaceFolders(listener);
}

export function onDidChangeSettings(listener: (event: vscode.ConfigurationChangeEvent) => void): vscode.Disposable {
    return vscode.workspace.onDidChangeConfiguration(listener);
}

/** 다른 PC 에서도 같은 호스트를 같게 보도록 켠 호스트와 쓰지 않기로 한 호스트 기록을 설정 동기화에 넣는다. */
export function syncRelayState(context: vscode.ExtensionContext): void {
    syncGlobalState(context, [HOSTS_STATE, DECLINED_STATE]);
}

/** Remote-SSH 가 실제로 쓰는 프록시 설정 값(모든 범위를 합친 값). */
export function sshProxySettings(): { http: unknown; https: unknown } {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    return { http: config.get<unknown>(SSH_HTTP_PROXY_KEY), https: config.get<unknown>(SSH_HTTPS_PROXY_KEY) };
}

/** 사용자 설정에 적힌 프록시 값. 이 확장은 사용자 설정만 고친다. */
export function userSshProxySettings(): { http: unknown; https: unknown } {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    return { http: config.inspect<unknown>(SSH_HTTP_PROXY_KEY)?.globalValue, https: config.inspect<unknown>(SSH_HTTPS_PROXY_KEY)?.globalValue };
}

export async function writeUserSshProxySettings(http: unknown, https: unknown): Promise<void> {
    const config = vscode.workspace.getConfiguration(SSH_SECTION);
    await config.update(SSH_HTTP_PROXY_KEY, http, vscode.ConfigurationTarget.Global);
    await config.update(SSH_HTTPS_PROXY_KEY, https, vscode.ConfigurationTarget.Global);
}

/** 사용자가 더한 도메인 설정 값. 배열이 아니면 빈 목록이다. 항목 검사는 부르는 쪽이 한다. */
export function additionalDomains(): unknown[] {
    const value = vscode.workspace.getConfiguration(RELAY_SECTION).get<unknown>(ADDITIONAL_DOMAINS_KEY);
    return Array.isArray(value) ? value : [];
}

/** 사용자가 더한 도메인 설정에 하나를 붙인다(사용자 설정). 이미 있으면 그대로 둔다. */
export async function addAdditionalDomain(domain: string): Promise<void> {
    const current = additionalDomains();
    if (!current.includes(domain)) {
        await vscode.workspace.getConfiguration(RELAY_SECTION).update(ADDITIONAL_DOMAINS_KEY, [...current, domain], vscode.ConfigurationTarget.Global);
    }
}

export function relayHosts(context: vscode.ExtensionContext): RelayHosts {
    return parseRelayHosts(context.globalState.get<unknown>(HOSTS_STATE));
}

/** 켠 호스트 기록을 저장하고 제거 정리 기록에도 더한다. 프록시 설정을 쓰기 전에 부른다. */
export async function saveRelayHosts(context: vscode.ExtensionContext, hosts: RelayHosts): Promise<void> {
    await context.globalState.update(HOSTS_STATE, hosts);
    await updateCleanupRecord(context);
}

/**
 * 켠 호스트를 확장 설치 폴더의 제거 정리 기록에 더한다. 확장을 지우면 VS Code 가 다음 시작 때 제거 훅(src/uninstall.ts)을 실행해
 * 이 값만 사용자 설정에서 지운다. 실패해도 중계는 계속한다(로그만 남긴다).
 * 업데이트한 뒤 원격 창을 열기 전에 지울 수도 있으므로 로컬 창에서도 활성화될 때 부른다.
 */
export async function updateCleanupRecord(context: vscode.ExtensionContext): Promise<void> {
    const userDir = userDirFromGlobalStorage(context.globalStorageUri.fsPath);
    if (!userDir) {
        logger().warn(`relay: cannot find the user settings folder from ${context.globalStorageUri.fsPath}; the relay settings will stay if this extension is removed`);
        return;
    }
    try {
        if (await recordCleanupEntries(context.extensionPath, userDir, relayHosts(context))) {
            logger().info('relay: updated the cleanup record for removal');
        }
    } catch (err) {
        logger().warn(`relay: could not update the cleanup record in ${context.extensionPath}: ${err}`);
    }
}

function stringList(context: vscode.ExtensionContext, key: string): string[] {
    const value = context.globalState.get<unknown>(key);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function isDeclined(context: vscode.ExtensionContext, host: string): boolean {
    return stringList(context, DECLINED_STATE).includes(host);
}

/** 그 호스트를 중계를 쓰지 않기로 한 호스트로 기록하거나(declined) 기록에서 뺀다. */
export async function setDeclined(context: vscode.ExtensionContext, host: string, declined: boolean): Promise<void> {
    const hosts = stringList(context, DECLINED_STATE);
    if (declined && !hosts.includes(host)) {
        await context.globalState.update(DECLINED_STATE, [...hosts, host]);
    } else if (!declined && hosts.includes(host)) {
        await context.globalState.update(DECLINED_STATE, hosts.filter((item) => item !== host));
    }
}

/** keys 중 아직 알리지 않은 것을 기록하고 돌려준다. 알림을 껐으면 빈 목록이다. */
export async function claimNotifications(context: vscode.ExtensionContext, keys: readonly string[]): Promise<string[]> {
    if (context.globalState.get<boolean>(QUIET_STATE) === true) {
        return [];
    }
    const notified = stringList(context, NOTIFIED_STATE);
    const fresh = keys.filter((key, index) => !notified.includes(key) && keys.indexOf(key) === index);
    if (fresh.length > 0) {
        await context.globalState.update(NOTIFIED_STATE, [...notified, ...fresh].slice(-MAX_NOTIFIED));
    }
    return fresh;
}

export async function silenceNotifications(context: vscode.ExtensionContext): Promise<void> {
    await context.globalState.update(QUIET_STATE, true);
}

/** 다시 연결된 뒤 마법사를 다시 열도록 남긴다. host 가 없으면 요청을 지운다. */
export async function requestSetupReopen(context: vscode.ExtensionContext, host: string | undefined): Promise<void> {
    await context.globalState.update(REOPEN_STATE, host ? { host, at: Date.now() } : undefined);
}

/** 이 호스트의 마법사 다시 열기 요청이 maxAgeMs 안에 있으면 지우고 true. 다른 호스트의 요청은 남긴다. */
export async function takeSetupReopen(context: vscode.ExtensionContext, host: string, maxAgeMs: number): Promise<boolean> {
    const value = context.globalState.get<unknown>(REOPEN_STATE);
    if (!isSetupReopenRequest(value, host, Date.now(), maxAgeMs)) {
        return false;
    }
    await context.globalState.update(REOPEN_STATE, undefined);
    return true;
}

async function remoteCall<T>(command: string, request: unknown, parse: (value: unknown) => T | undefined): Promise<T> {
    const value = await vscode.commands.executeCommand<unknown>(command, request);
    const parsed = parse(value);
    if (parsed === undefined) {
        throw new Error(`the remote extension returned an invalid reply to ${command}`);
    }
    return parsed;
}

export function remotePrepare(renew: boolean): Promise<RelayPrepareResult> {
    return remoteCall(RELAY_PREPARE_COMMAND, { renew }, parsePrepareResult);
}

/** 원격 중계 상태. probe 의 목적지에 원격에서 직접 연결해 본 결과도 받는다(비면 확인하지 않는다). */
export function remoteStatus(probe: RelayTarget[]): Promise<RelayRemoteStatus> {
    return remoteCall(RELAY_STATUS_COMMAND, { probe }, parseRemoteStatus);
}

export function remoteStart(port: number, domains: string[]): Promise<RelayStartResult> {
    return remoteCall(RELAY_START_COMMAND, { port, allowedDomains: domains }, parseStartResult);
}

export function remoteEvents(after: number): Promise<RelayEvents> {
    return remoteCall(RELAY_EVENTS_COMMAND, { after }, parseEvents);
}

export async function remoteStop(): Promise<void> {
    await vscode.commands.executeCommand(RELAY_STOP_COMMAND);
}

/**
 * 원격 확장이 이 창의 원격 서버를 끄게 하고, 꺼지기를 기다렸다가 창을 다시 로드한다. 다시 연결할 때 Remote-SSH 가 새 프록시 설정으로 서버를 시작한다.
 * 같은 서버를 쓰는 다른 창도 연결이 끊겼다가 다시 연결된다. 원격 확장이 서버를 찾지 못하면 예외를 던지고 다시 로드하지 않는다.
 */
export async function restartRemoteServer(): Promise<void> {
    await vscode.commands.executeCommand(RELAY_RESTART_SERVER_COMMAND);
    await new Promise((resolve) => setTimeout(resolve, SERVER_STOP_WAIT_MS));
    await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
}

/** 설정 화면에서 사용자가 더하는 허용 목록 설정을 연다. */
export async function openAdditionalDomainsSetting(): Promise<void> {
    await vscode.commands.executeCommand(OPEN_SETTINGS_COMMAND, ADDITIONAL_DOMAINS_SETTING);
}

export async function confirm(message: string, detail: string, action: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

/** 원격에서 직접 연결하지 못한 도메인을 알린다. 고른 동작을 돌려준다. */
export function showBlockedDomains(message: string, actions: string[]): Thenable<string | undefined> {
    return vscode.window.showWarningMessage(message, ...actions);
}

export function showRelayError(message: string): void {
    void vscode.window.showErrorMessage(message);
}
