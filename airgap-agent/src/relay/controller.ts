/**
 * 인터넷 중계(로컬 쪽) 흐름. 창마다 이 창의 Remote-SSH 호스트를 보고 켜져 있으면 원격 확장에 붙어 터널 연결 묶음을 돌린다.
 *
 * 꺼져 있으면 원격에서 허용 목록의 목적지에 직접 연결해 보게 한다. 모두 닿지 않으면(폐쇄망) 마법사가 켜기를 꼭 할 일로 보여 준다.
 * 켜기: 원격 확장이 고정 포트를 정하면 Remote-SSH 호스트별 프록시 설정에 그 주소를 쓴다. 원격 서버가 그 설정으로 시작하지 않았으면
 * 확인을 한 번 받고 다시 시작한다. 확인을 받기 전에는 설정을 쓰지 않는다.
 * 끄기: 이 확장이 쓴 값만 지운다. 원격 프록시는 서버를 다시 시작할 때까지 모든 요청을 직접 연결하므로 바로 다시 시작하지 않아도 된다.
 * 허용 목록은 이 PC 의 설정이다. 원격에도 보내 어느 요청을 넘길지 정하게 하지만, 실제 연결은 이 PC 가 목록을 다시 확인하고 한다.
 */

import { logger } from 'airgap-agent-common/logger';
import { RELAY_PROBE_MAX_TARGETS } from 'airgap-agent-common/relay';
import type { RelayEvent } from 'airgap-agent-common/relay';
import { DEFAULT_RELAY_PORTS, isRelayAllowed, parseRelayRules, relayProbeTargets } from 'airgap-agent-common/relay-service';
import type { RelayRule } from 'airgap-agent-common/relay-service';
import * as vscode from 'vscode';

import { waitForRemoteExtension } from '../setup/controller';
import * as adapter from './adapter';
import type { RelayStatus } from './model';
import { notificationKey, parseEndpoint, relayConfigState, relayProxyUrl, sshProxyKey, withHostProxy, withoutHostProxy } from './service';
import { RelayPool } from './pool';

/** 창마다 열어 둘 대기 터널 연결 수. */
const IDLE_LINKS = 4;
/** 터널을 잃었거나 원격 일 받기에 실패했을 때 다시 시도하기 전 기다리는 시간. */
const RETRY_MS = 3_000;
/** 원격 서버를 다시 시작한 뒤 마법사를 다시 여는 요청이 유효한 시간. 다시 연결이 늦어도 넉넉하게 둔다. */
const SETUP_REOPEN_MAX_AGE_MS = 10 * 60_000;
const RESTART_ACTION = 'Restart Remote Server';
const TURN_ON_ACTION = 'Turn On and Restart';
const RELAY_DOMAIN_ACTION = 'Relay This Domain';
const QUIET_ACTION = "Don't Show Again";
const OVERRIDDEN_MESSAGE = 'The Remote-SSH proxy settings for this host were changed by hand, so they are left as they are and the relay is not used.';

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export class RelayController implements vscode.Disposable {
    private readonly log = logger();
    private readonly changed = new vscode.EventEmitter<void>();
    /** 상태가 바뀌면 알린다. 마법사가 다시 그린다. */
    readonly onDidChange = this.changed.event;
    private readonly disposables: vscode.Disposable[] = [this.changed];
    private current: RelayStatus = { state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, busy: false, internet: 'unknown', declined: false };
    private pool: RelayPool | undefined;
    private rules: RelayRule[] = [];
    /** 붙기를 새로 시작할 때마다 올린다. 앞선 붙기가 늦게 끝나도 상태를 덮어쓰지 않게 한다. */
    private generation = 0;
    /** 이 창에서 이미 알린 터널 실패(호스트). */
    private readonly relayFailures = new Set<string>();
    private disposed = false;

    constructor(private readonly context: vscode.ExtensionContext) {}

    status(): RelayStatus {
        return this.current;
    }

    start(): void {
        adapter.syncRelayState(this.context);
        this.disposables.push(
            adapter.onDidChangeWindowFolders(() => void this.refresh()),
            adapter.onDidChangeSettings((event) => {
                if (event.affectsConfiguration(adapter.SSH_HTTP_PROXY_SETTING) || event.affectsConfiguration(adapter.SSH_HTTPS_PROXY_SETTING)) {
                    void this.refresh();
                } else if (event.affectsConfiguration(adapter.ALLOWED_DOMAINS_SETTING)) {
                    void this.updateRules();
                }
            }),
        );
        void this.refresh();
    }

    dispose(): void {
        this.disposed = true;
        this.generation += 1;
        this.pool?.stop();
        for (const item of this.disposables) {
            item.dispose();
        }
    }

    /** 이 호스트에서 중계를 쓰지 않기로 한다. 폐쇄망이어도 마법사가 다시 권하지 않는다. 켜는 단추는 그대로 둔다. */
    async decline(): Promise<void> {
        const host = this.current.host;
        if (host && !this.current.declined) {
            await adapter.setDeclined(this.context, host, true);
            this.log.info(`relay: not using the relay for ${host}`);
            this.set({ declined: true });
        }
    }

    private set(change: Partial<RelayStatus>): void {
        this.current = { ...this.current, ...change };
        this.changed.fire();
    }

    private hostKey(): string | undefined {
        const authority = adapter.windowAuthority();
        return authority ? sshProxyKey(authority) : undefined;
    }

    /** 설정과 기록을 다시 보고, 켜져 있으면 원격에 붙는다. */
    async refresh(): Promise<void> {
        const generation = ++this.generation;
        this.pool?.stop();
        this.pool = undefined;
        const host = this.hostKey();
        if (!host) {
            this.set({ state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, internet: 'unknown', declined: false });
            return;
        }
        const record = adapter.relayHosts(this.context)[host];
        const declined = adapter.isDeclined(this.context, host);
        const { http, https } = adapter.sshProxySettings();
        const config = relayConfigState(record, http, https, host);
        // 같은 호스트에서 다시 보는 동안 앞서 확인한 결과를 지우지 않는다. 마법사가 깜박이지 않게 한다.
        const internet = host === this.current.host ? this.current.internet : 'unknown';
        if (config === 'overridden' || !record) {
            this.set({ state: config === 'overridden' ? 'overridden' : 'off', host, port: record?.port, proxy: undefined, message: config === 'overridden' ? OVERRIDDEN_MESSAGE : undefined, internet, declined });
            if (config === 'off') {
                await this.checkInternet(generation);
            }
            return;
        }
        this.set({ state: 'connecting', host, port: record.port, proxy: undefined, message: undefined, internet, declined });
        await this.attach(generation, record.port);
    }

    /** 꺼져 있을 때 원격이 허용 목록의 목적지에 직접 닿는지 확인한다. 원격 확장이 준비되지 않았으면 모르는 것으로 둔다. */
    private async checkInternet(generation: number): Promise<void> {
        const readiness = await waitForRemoteExtension(this.context);
        if (generation !== this.generation || !readiness.ready) {
            return;
        }
        this.loadRules();
        try {
            const remote = await adapter.remoteStatus(relayProbeTargets(this.rules, RELAY_PROBE_MAX_TARGETS));
            if (generation === this.generation) {
                this.log.info(`relay: ${this.current.host} internet: ${remote.internet}${remote.envProxy ? ` (the remote server uses ${remote.envProxy})` : ''}`);
                this.set({ internet: remote.internet });
            }
        } catch (err) {
            this.log.warn(`relay: could not check the internet connection of the remote host: ${err}`);
        }
    }

    private async attach(generation: number, port: number): Promise<void> {
        const readiness = await waitForRemoteExtension(this.context);
        if (generation !== this.generation) {
            return;
        }
        if (!readiness.ready) {
            this.set({ state: 'error', message: readiness.reason });
            return;
        }
        try {
            const remote = await adapter.remoteStatus([]);
            if (generation !== this.generation) {
                return;
            }
            if (remote.envPort !== port) {
                this.log.info(`relay: the remote server was started with ${remote.envProxy ?? 'no proxy'}; it needs a restart to use port ${port}`);
                this.set({ state: 'restart', message: undefined });
                return;
            }
            const domains = this.loadRules();
            const started = await adapter.remoteStart(port, domains);
            if (generation !== this.generation) {
                return;
            }
            const endpoint = parseEndpoint(started.endpoint);
            if (!endpoint) {
                throw new Error(`the remote extension returned an invalid tunnel address: ${started.endpoint}`);
            }
            this.pool = new RelayPool({
                endpoint,
                token: started.token,
                idleTarget: IDLE_LINKS,
                isAllowed: (host, targetPort) => isRelayAllowed(host, targetPort, this.rules),
                log: this.log,
                onLost: () => this.onLost(generation),
                onTargetFailed: (host, targetPort, reason) => void this.reportRelayFailure(host, targetPort, reason),
            });
            this.pool.start();
            this.log.info(`relay: on for ${this.current.host} (port ${port}, proxy ${started.proxy})`);
            this.set({ state: started.proxy === 'conflict' ? 'conflict' : 'on', proxy: started.proxy, message: undefined });
            void this.watchEvents(generation);
        } catch (err) {
            if (generation === this.generation) {
                this.log.error(`relay: could not start: ${err}`);
                this.set({ state: 'error', message: errorText(err) });
            }
        }
    }

    /** 허용 목록 설정을 읽어 규칙으로 바꾼다. 읽지 못한 항목은 로그에 남긴다. */
    private loadRules(): string[] {
        const domains = adapter.allowedDomains();
        const { rules, invalid } = parseRelayRules(domains);
        if (invalid.length > 0) {
            this.log.warn(`relay: ignored invalid entries in ${adapter.ALLOWED_DOMAINS_SETTING}: ${invalid.join(', ')}`);
        }
        this.rules = rules;
        return domains;
    }

    /** 허용 목록이 바뀌면 이 PC 의 규칙을 바꾸고 원격에도 보낸다. */
    private async updateRules(): Promise<void> {
        const domains = this.loadRules();
        if (this.current.state !== 'on' || this.current.port === undefined) {
            return;
        }
        try {
            await adapter.remoteStart(this.current.port, domains);
            this.log.info(`relay: updated the relay list (${this.rules.length} rule(s))`);
        } catch (err) {
            this.log.warn(`relay: could not send the relay list to the remote host: ${err}`);
        }
    }

    private onLost(generation: number): void {
        if (generation !== this.generation || this.disposed) {
            return;
        }
        this.set({ state: 'connecting', message: undefined });
        void delay(RETRY_MS).then(() => {
            if (generation === this.generation && !this.disposed) {
                void this.refresh();
            }
        });
    }

    /** 원격에서 생긴 일을 받아 처리한다. 붙기가 바뀌면 멈춘다. */
    private async watchEvents(generation: number): Promise<void> {
        let after = 0;
        while (generation === this.generation && !this.disposed) {
            try {
                const { next, events } = await adapter.remoteEvents(after);
                if (generation !== this.generation) {
                    return;
                }
                after = next;
                for (const event of events) {
                    await this.handleEvent(event);
                }
            } catch (err) {
                this.log.debug(`relay: could not read remote events: ${err}`);
                await delay(RETRY_MS);
            }
        }
    }

    private async handleEvent(event: RelayEvent): Promise<void> {
        if (event.kind === 'proxyState') {
            if (this.current.state === 'on' || this.current.state === 'conflict') {
                this.set({ state: event.proxy === 'conflict' ? 'conflict' : 'on', proxy: event.proxy });
            }
        } else if (event.kind === 'directFailed') {
            await this.reportBlocked(event.host, event.port);
        } else {
            await this.reportRelayFailure(event.host, event.port, event.reason);
        }
    }

    /** 허용 목록 밖이라 원격에서 직접 연결했는데 실패한 도메인을 한 번 알린다. */
    private async reportBlocked(host: string, port: number): Promise<void> {
        if (!(await adapter.claimNotification(this.context, notificationKey(host)))) {
            return;
        }
        const where = this.current.host ?? 'the remote host';
        const choice = await adapter.showBlockedDomain(`${host} could not be reached from ${where}. It is not on the relay list, so the remote host tried to connect to it directly.`, [RELAY_DOMAIN_ACTION, QUIET_ACTION]);
        if (choice === RELAY_DOMAIN_ACTION) {
            await adapter.addAllowedDomain(DEFAULT_RELAY_PORTS.includes(port) ? host : `${host}:${port}`);
            this.log.info(`relay: added ${host} to the relay list`);
        } else if (choice === QUIET_ACTION) {
            await adapter.silenceNotifications(this.context);
        }
    }

    /** 허용 목록의 도메인을 이 PC 가 연결하지 못했으면 이 창에서 한 번 알린다. */
    private async reportRelayFailure(host: string, port: number, reason: string): Promise<void> {
        const key = notificationKey(host);
        if (this.relayFailures.has(key)) {
            return;
        }
        this.relayFailures.add(key);
        adapter.showRelayError(`Could not reach ${host}:${port} through this computer. ${reason}`);
    }

    /** 이 창의 호스트에서 중계를 켠다. 원격 서버를 다시 시작해야 하면 확인을 한 번 받는다. */
    async turnOn(): Promise<void> {
        const host = this.current.host;
        await this.changePort(false, `Turn on the internet relay for ${host}?`, TURN_ON_ACTION);
    }

    /** 다른 프로그램이 포트를 쓸 때 다른 포트로 바꾼다. */
    async useAnotherPort(): Promise<void> {
        const host = this.current.host;
        await this.changePort(true, `Use another relay port on ${host}?`, RESTART_ACTION);
    }

    /**
     * 원격 확장에 포트를 정하게 하고 Remote-SSH 프록시 설정에 쓴다. 원격 서버가 그 포트로 시작하지 않았으면 쓰기 전에 다시 시작할지 묻고,
     * 동의하면 설정을 쓴 뒤 바로 다시 시작한다. 취소하면 설정을 바꾸지 않는다.
     */
    private async changePort(renew: boolean, question: string, action: string): Promise<void> {
        const host = this.current.host;
        if (!host || this.current.busy) {
            return;
        }
        this.set({ busy: true, message: undefined });
        let restartNeeded: boolean;
        try {
            const readiness = await waitForRemoteExtension(this.context);
            if (!readiness.ready) {
                throw new Error(readiness.reason);
            }
            const { port } = await adapter.remotePrepare(renew);
            restartNeeded = (await adapter.remoteStatus([])).envPort !== port;
            if (restartNeeded && !(await adapter.confirm(question, this.restartDetail(host), action))) {
                this.set({ busy: false });
                return;
            }
            const url = relayProxyUrl(port);
            const user = adapter.userSshProxySettings();
            const http = withHostProxy(user.http, host, url);
            const https = withHostProxy(user.https, host, url);
            if (!http || !https) {
                throw new Error(`${adapter.SSH_HTTP_PROXY_SETTING} or ${adapter.SSH_HTTPS_PROXY_SETTING} has a value this extension cannot change. Remove it in Settings (JSON) and try again.`);
            }
            const hosts = adapter.relayHosts(this.context);
            await adapter.saveRelayHosts(this.context, { ...hosts, [host]: { port } });
            await adapter.writeUserSshProxySettings(http, https);
            await adapter.setDeclined(this.context, host, false);
            this.log.info(`relay: turned on for ${host} with port ${port}`);
        } catch (err) {
            this.log.error(`relay: could not turn on: ${err}`);
            this.set({ busy: false, state: 'error', message: errorText(err) });
            return;
        }
        this.set({ busy: false });
        await this.refresh();
        if (restartNeeded && this.current.state === 'restart') {
            await this.restartNow(host);
        }
    }

    /** 이 창의 호스트에서 중계를 끈다. */
    async turnOff(): Promise<void> {
        const host = this.current.host;
        if (!host || this.current.busy) {
            return;
        }
        this.set({ busy: true, message: undefined });
        const hosts = adapter.relayHosts(this.context);
        const record = hosts[host];
        try {
            this.generation += 1;
            this.pool?.stop();
            this.pool = undefined;
            await adapter.remoteStop().then(undefined, (err) => this.log.warn(`relay: the remote extension could not stop the relay: ${err}`));
            if (record) {
                const url = relayProxyUrl(record.port);
                const user = adapter.userSshProxySettings();
                const http = withoutHostProxy(user.http, host, url);
                const https = withoutHostProxy(user.https, host, url);
                if (http.changed || https.changed) {
                    await adapter.writeUserSshProxySettings(http.changed ? http.value : user.http, https.changed ? https.value : user.https);
                }
            }
            const rest = Object.fromEntries(Object.entries(hosts).filter(([name]) => name !== host));
            await adapter.saveRelayHosts(this.context, rest);
            await adapter.setDeclined(this.context, host, true);
            this.log.info(`relay: turned off for ${host}`);
        } catch (err) {
            this.log.error(`relay: could not turn off: ${err}`);
            this.set({ busy: false, state: 'error', message: errorText(err) });
            return;
        }
        this.set({ busy: false });
        await this.refresh();
    }

    /** 허용 목록 설정을 연다. */
    async editDomains(): Promise<void> {
        await adapter.openAllowedDomainsSetting();
    }

    /** 이 창이 중계 때문에 원격 서버를 다시 시작한 직후면 true(한 번만). 마법사가 다시 열어 결과를 보여 준다. */
    async takeSetupReopen(): Promise<boolean> {
        const host = this.hostKey();
        return host !== undefined && (await adapter.takeSetupReopen(this.context, host, SETUP_REOPEN_MAX_AGE_MS));
    }

    /** 원격 서버를 다시 시작해 설정을 적용한다. 확인을 받는다. */
    async restart(): Promise<void> {
        const host = this.current.host;
        if (host && (await adapter.confirm(`Restart the VS Code Server on ${host}?`, this.restartDetail(host), RESTART_ACTION))) {
            await this.restartNow(host);
        }
    }

    private restartDetail(host: string): string {
        return `The relay takes effect when the remote VS Code Server starts again, so it restarts now. Terminals and programs started from VS Code on ${host} stop, and other windows connected to ${host} reconnect. Save your work first.`;
    }

    private async restartNow(host: string): Promise<void> {
        this.log.info(`relay: restarting the remote server on ${host}`);
        this.set({ busy: true });
        try {
            await adapter.requestSetupReopen(this.context, host);
            await adapter.restartRemoteServer();
        } catch (err) {
            this.log.error(`relay: could not restart the remote server: ${err}`);
            await adapter.requestSetupReopen(this.context, undefined);
            this.set({ busy: false });
            adapter.showRelayError(`Could not restart the VS Code Server on ${host}. ${errorText(err)} Use "Remote-SSH: Kill VS Code Server on Host..." and reconnect.`);
        }
    }
}
