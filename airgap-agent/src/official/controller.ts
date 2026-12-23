/**
 * 공식 에이전트 확장(Claude Code, Codex) 원격 설치 경계.
 *
 * 원격 확장이 알려 준 목록으로 원격에 무엇이 설치되어 있는지 알고, 마법사에서 사용자가 누르면 설치한다.
 * 설치는 사용자 확인이 필요한 일이므로 묻지 않고 하지 않는다. 업데이트는 VS Code 자동 업데이트에 맡긴다.
 * 원격에 없는 확장은 마법사의 할 일이다. 사용자가 쓰지 않는다고 하면([Don't Use]) 모든 호스트에서 할 일로 보지 않는다.
 * 원격 상태는 원격 확장이 준비된 뒤 처음 받고, 창이 포커스를 받거나 마법사를 열 때와 설치한 뒤에 다시 묻는다.
 * 사용자가 확장 보기에서 직접 설치하거나 지워도 그때 반영된다.
 */

import { logger } from 'airgap-agent-common/logger';
import type { RemoteExtensionInfo } from 'airgap-agent-common/remote';
import * as vscode from 'vscode';

import { currentInventory } from '../setup/controller';
import * as adapter from './adapter';
import type { InstallRun, OfficialAgent, OfficialStatus } from './model';
import { installedVersion, officialExtension, officialItems, withNotUsed } from './service';

/** 설치가 끝난 뒤 원격 확장 호스트가 새 확장을 켤 때까지 다시 확인하는 횟수와 간격. */
const APPEAR_ATTEMPTS = 10;
const APPEAR_RETRY_MS = 1000;
const THE_REMOTE_HOST = 'the remote host';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OfficialExtensions implements vscode.Disposable {
    private readonly log = logger();
    private readonly changed = new vscode.EventEmitter<void>();
    /** 상태가 바뀌면 알린다. 마법사가 다시 그린다. */
    readonly onDidChange = this.changed.event;
    private readonly runs = new Map<OfficialAgent, InstallRun>();
    private installed: RemoteExtensionInfo[] = [];
    private known = false;
    private host: string | undefined;

    constructor(private readonly context: vscode.ExtensionContext) {
        adapter.syncOfficialState(context);
    }

    status(): OfficialStatus {
        return { known: this.known, host: this.host, items: officialItems(this.installed, this.runs, adapter.notUsedExtensions(this.context)) };
    }

    /** 그 확장을 쓰지 않는다고 기록한다. 모든 호스트에서 할 일로 보지 않는다. [Install] 을 누르면 기록에서 뺀다. */
    async decline(agent: OfficialAgent): Promise<void> {
        const extension = officialExtension(agent);
        if (extension) {
            await this.setNotUsed(extension.id, true);
            this.log.info(`${extension.id} is marked as not used; the setup no longer asks to install it`);
        }
        this.changed.fire();
    }

    /** 원격 확장이 준비된 뒤 받은 목록으로 상태를 정한다. */
    update(host: string, installed: RemoteExtensionInfo[]): void {
        this.host = host;
        this.known = true;
        this.log.info(`official extensions on ${host}: ${installed.length > 0 ? installed.map((info) => `${info.id} ${info.version}`).join(', ') : '<none>'}`);
        this.installed = installed;
        this.changed.fire();
    }

    /** 원격 상태를 다시 묻는다. 원격 확장이 아직 준비되지 않았으면(처음 상태를 받기 전) 묻지 않는다. */
    async refresh(): Promise<void> {
        if (!this.known) {
            return;
        }
        try {
            const inventory = await currentInventory(this.context);
            if (inventory) {
                this.set(inventory.official);
            }
        } catch (err) {
            this.log.warn(`could not check the official extensions on ${this.host}: ${err}`);
        }
    }

    /** 원격에 공식 확장을 설치한다. 마법사에서 사용자가 눌렀을 때 부른다. 이미 있거나 설치 중이면 하지 않는다. */
    async install(agent: OfficialAgent): Promise<void> {
        const extension = officialExtension(agent);
        if (!extension || !this.known || this.runs.get(agent)?.installing || installedVersion(this.installed, extension.id) !== undefined) {
            this.changed.fire();
            return;
        }
        const host = this.host ?? THE_REMOTE_HOST;
        await this.setNotUsed(extension.id, false);
        this.runs.set(agent, { installing: true, error: undefined });
        this.changed.fire();
        this.log.info(`installing ${extension.id} on ${host}`);
        let error: string | undefined;
        try {
            await adapter.installFromMarketplace(extension.id);
            if (!(await this.waitUntilInstalled(extension.id))) {
                error = `VS Code finished, but ${extension.name} is not running on ${host}. Open the Extensions view and use "Install in SSH: ${host}" on ${extension.name}, or check whether it is disabled there.`;
            }
        } catch (err) {
            if (adapter.isCanceled(err)) {
                this.log.info(`installing ${extension.id} was canceled`);
            } else {
                error = `Could not install ${extension.name} on ${host}: ${err instanceof Error ? err.message : String(err)}`;
            }
            await this.refresh();
        }
        if (error) {
            this.log.warn(error);
        } else if (installedVersion(this.installed, extension.id) !== undefined) {
            this.log.info(`${extension.id} ${installedVersion(this.installed, extension.id)} is installed on ${host}`);
        }
        this.runs.set(agent, { installing: false, error });
        this.changed.fire();
    }

    dispose(): void {
        this.changed.dispose();
    }

    /** 설치가 끝난 뒤 원격 확장 호스트에 그 확장이 보일 때까지 잠깐 기다린다. 보이면 true. */
    private async waitUntilInstalled(id: string): Promise<boolean> {
        for (let attempt = 1; attempt <= APPEAR_ATTEMPTS; attempt++) {
            await this.refresh();
            if (installedVersion(this.installed, id) !== undefined) {
                return true;
            }
            if (attempt < APPEAR_ATTEMPTS) {
                await delay(APPEAR_RETRY_MS);
            }
        }
        return false;
    }

    private async setNotUsed(id: string, notUsed: boolean): Promise<void> {
        const list = adapter.notUsedExtensions(this.context);
        const next = withNotUsed(list, id, notUsed);
        if (next !== list) {
            await adapter.saveNotUsedExtensions(this.context, next);
        }
    }

    private set(installed: RemoteExtensionInfo[]): void {
        const before = JSON.stringify(this.installed);
        this.installed = installed;
        if (JSON.stringify(installed) !== before) {
            this.changed.fire();
        }
    }
}
