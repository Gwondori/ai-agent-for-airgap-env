/**
 * 인터넷 중계(로컬 쪽) 흐름. 창마다 이 창의 Remote-SSH 호스트를 보고 켜져 있으면 원격 확장에 붙어 터널 연결 묶음을 돌린다.
 *
 * 꺼져 있으면 원격에서 허용 목록의 목적지에 직접 연결해 보게 한다. 모두 닿지 않으면(폐쇄망) 마법사가 켜기를 꼭 할 일로 보여 준다.
 * 켜기: 원격 확장이 고정 포트를 정하면 Remote-SSH 호스트별 프록시 설정에 그 주소를 쓴다. 원격 서버가 그 설정으로 시작하지 않았으면
 * 확인을 한 번 받고 다시 시작한다. 확인을 받기 전에는 설정을 쓰지 않는다.
 * 끄기: 이 확장이 쓴 값만 지운다. 원격 프록시는 서버를 다시 시작할 때까지 모든 요청을 직접 연결하므로 바로 다시 시작하지 않아도 된다.
 * 허용 목록은 늘 중계하는 기본 목록에 사용자가 설정으로 더한 것을 붙인 것이다. 원격에도 보내 어느 요청을 넘길지 정하게 하지만,
 * 실제 연결은 이 PC 가 목록을 다시 확인하고 한다.
 * 목록 밖이라 원격에서 직접 연결했는데 닿지 못한 도메인은 모아서 마법사에 보여 주고, 처음 보는 것이 있으면 잠시 모았다가 알림 하나로 알린다.
 * 폐쇄망에서는 VS Code 자체 통신 등 없어도 되는 연결이 창을 열자마자 여럿 실패하므로 도메인마다 알리지 않는다.
 */

import { logger } from 'airgap-agent-common/logger';
import { RELAY_PROBE_MAX_TARGETS } from 'airgap-agent-common/relay';
import type { RelayEvent } from 'airgap-agent-common/relay';
import { isRelayAllowed, parseRelayRules, relayProbeTargets } from 'airgap-agent-common/relay-service';
import type { RelayRule } from 'airgap-agent-common/relay-service';
import * as vscode from 'vscode';

import { waitForRemoteExtension } from '../setup/controller';
import * as adapter from './adapter';
import type { RelayStatus } from './model';
import { blockedNotice, blockedTarget, BUILT_IN_RELAY_DOMAINS, mergeRelayDomains, notificationKey, parseEndpoint, relayConfigState, relayProxyUrl, sshProxyKey, withBlocked, withHostProxy, withoutHostProxy } from './service';
import { RelayPool } from './pool';

/** 창마다 열어 둘 대기 터널 연결 수. */
const IDLE_LINKS = 4;
/** 터널을 잃었거나 원격 일 받기에 실패했을 때 다시 시도하기 전 기다리는 시간. */
const RETRY_MS = 3_000;
/** 원격 서버를 다시 시작한 뒤 마법사를 다시 여는 요청이 유효한 시간. 다시 연결이 늦어도 넉넉하게 둔다. */
const SETUP_REOPEN_MAX_AGE_MS = 10 * 60_000;
const RESTART_ACTION = 'Restart Remote Server';
const TURN_ON_ACTION = 'Turn On and Restart';
const SHOW_ACTION = 'Show in Setup';
const QUIET_ACTION = "Don't Show Again";
/** 닿지 못한 도메인을 처음 받은 뒤 알리기 전에 더 모으는 시간. 창을 열 때 한꺼번에 생기는 실패를 알림 하나로 묶는다. */
const BLOCKED_NOTICE_DELAY_MS = 5_000;
/** 마법사에 보여 줄 닿지 못한 도메인 수. 넘으면 오래된 것부터 버린다. */
const MAX_BLOCKED = 50;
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
    private readonly askedForSetup = new vscode.EventEmitter<void>();
    /** 사용자가 알림에서 [Show in Setup] 을 눌렀다. 마법사가 열린다. */
    readonly onDidAskForSetup = this.askedForSetup.event;
    private readonly disposables: vscode.Disposable[] = [this.changed, this.askedForSetup];
    private current: RelayStatus = { state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, busy: false, internet: 'unknown', declined: false, addedDomains: [], blocked: [] };
    private pool: RelayPool | undefined;
    private rules: RelayRule[] = [];
    /** 마지막으로 로그에 남긴 읽지 못한 허용 목록 항목. 같은 경고를 되풀이하지 않는다. */
    private lastInvalid = '';
    /** 붙기를 새로 시작할 때마다 올린다. 앞선 붙기가 늦게 끝나도 상태를 덮어쓰지 않게 한다. */
    private generation = 0;
    /** 이 창에서 이미 알린 터널 실패(호스트). */
    private readonly relayFailures = new Set<string>();
    /** 닿지 못한 도메인 알림을 띄우기 전에 모으는 타이머. */
    private blockedNoticeTimer: NodeJS.Timeout | undefined;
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
                } else if (event.affectsConfiguration(adapter.ADDITIONAL_DOMAINS_SETTING)) {
                    void this.updateRules();
                }
            }),
        );
        void this.refresh();
    }

    dispose(): void {
        this.disposed = true;
        this.generation += 1;
        clearTimeout(this.blockedNoticeTimer);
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
        this.loadRules();
        if (!host) {
            this.set({ state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, internet: 'unknown', declined: false, blocked: [] });
            return;
        }
        const record = adapter.relayHosts(this.context)[host];
        const declined = adapter.isDeclined(this.context, host);
        const { http, https } = adapter.sshProxySettings();
        const config = relayConfigState(record, http, https, host);
        // 같은 호스트에서 다시 보는 동안 앞서 확인한 결과와 닿지 못한 도메인을 지우지 않는다. 마법사가 깜박이지 않게 한다.
        const sameHost = host === this.current.host;
        const internet = sameHost ? this.current.internet : 'unknown';
        const blocked = sameHost ? this.current.blocked : [];
        // 기록이 남아 있어도 설정이 없으면(제거 정리 뒤 다시 설치 등) 꺼진 것으로 본다. 붙으면 설정 없이 중계하게 된다.
        if (config !== 'on' || !record) {
            this.set({ state: config === 'overridden' ? 'overridden' : 'off', host, port: record?.port, proxy: undefined, message: config === 'overridden' ? OVERRIDDEN_MESSAGE : undefined, internet, declined, blocked });
            if (config === 'off') {
                await this.checkInternet(generation);
            }
            return;
        }
        this.set({ state: 'connecting', host, port: record.port, proxy: undefined, message: undefined, internet, declined, blocked });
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

    /** 기본 목록과 사용자가 더한 도메인을 합쳐 규칙으로 바꾼다. 읽지 못한 항목은 로그에 남긴다(같은 항목은 한 번만). */
    private loadRules(): string[] {
        const setting = adapter.additionalDomains();
        const domains = mergeRelayDomains(BUILT_IN_RELAY_DOMAINS, setting);
        const { rules, invalid } = parseRelayRules(domains);
        const invalidText = invalid.join(', ');
        if (invalid.length > 0 && invalidText !== this.lastInvalid) {
            this.log.warn(`relay: ignored invalid entries in ${adapter.ADDITIONAL_DOMAINS_SETTING}: ${invalidText}`);
        }
        this.lastInvalid = invalidText;
        this.rules = rules;
        const added = setting.filter((item): item is string => typeof item === 'string');
        if (added.join('\n') !== this.current.addedDomains.join('\n')) {
            this.set({ addedDomains: added });
        }
        return domains;
    }

    /** 허용 목록이 바뀌면 이 PC 의 규칙을 바꾸고 원격에도 보낸다. 목록에 들어간 도메인은 닿지 못한 목록에서 뺀다. */
    private async updateRules(): Promise<void> {
        const domains = this.loadRules();
        const blocked = this.current.blocked.filter((item) => !isRelayAllowed(item.host, item.port, this.rules));
        if (blocked.length !== this.current.blocked.length) {
            this.set({ blocked });
        }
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
            this.noteBlocked(event.host, event.port);
        } else {
            await this.reportRelayFailure(event.host, event.port, event.reason);
        }
    }

    /** 허용 목록 밖이라 원격에서 직접 연결했는데 닿지 못한 도메인을 목록에 넣고, 잠시 모았다가 알린다. */
    private noteBlocked(host: string, port: number): void {
        // 목록에 더한 뒤 늦게 도착한 일이다.
        if (isRelayAllowed(host, port, this.rules)) {
            return;
        }
        const blocked = withBlocked(this.current.blocked, blockedTarget(host, port), MAX_BLOCKED);
        if (blocked !== this.current.blocked) {
            this.log.info(`relay: ${host}:${port} is not on the relay list and could not be reached directly`);
            this.set({ blocked });
        }
        if (this.blockedNoticeTimer === undefined) {
            this.blockedNoticeTimer = setTimeout(() => {
                this.blockedNoticeTimer = undefined;
                void this.showBlockedNotice();
            }, BLOCKED_NOTICE_DELAY_MS);
        }
    }

    /** 닿지 못한 도메인 중 아직 알리지 않은 것을 알림 하나로 알린다. 한 번 알린 도메인은 다시 알리지 않는다. */
    private async showBlockedNotice(): Promise<void> {
        if (this.disposed) {
            return;
        }
        const fresh = await adapter.claimNotifications(this.context, this.current.blocked.map((item) => notificationKey(item.domain)));
        if (fresh.length === 0) {
            return;
        }
        const choice = await adapter.showBlockedDomains(blockedNotice(fresh, this.current.host ?? 'the remote host'), [SHOW_ACTION, QUIET_ACTION]);
        if (choice === SHOW_ACTION) {
            this.askedForSetup.fire();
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

    /** 사용자가 더하는 허용 목록 설정을 연다. */
    async editDomains(): Promise<void> {
        await adapter.openAdditionalDomainsSetting();
    }

    /** 닿지 못한 도메인 하나를 사용자 허용 목록에 더한다. 목록에 있는 것만 받는다. 설정이 바뀌면 규칙과 원격에 반영된다. */
    async relayDomain(domain: string): Promise<void> {
        const item = this.current.blocked.find((entry) => entry.domain === domain);
        if (!item?.relayable) {
            return;
        }
        await adapter.addAdditionalDomain(item.domain);
        this.log.info(`relay: added ${item.domain} to ${adapter.ADDITIONAL_DOMAINS_SETTING}`);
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
