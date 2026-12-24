/**
 * Flow of the internet relay (local side). Each window looks at its Remote-SSH host, and if the relay is on, connects to the remote extension and runs the pool of tunnel connections.
 *
 * While off, it has the remote host try direct connections to destinations on the relay list. If none can be reached (air-gapped network), the setup page shows turning on as a required task.
 * Turning on: once the remote extension chooses a fixed port, that address is written to the per-host Remote-SSH proxy setting. If the remote server did not start with that setting,
 * confirmation is asked once and then the server restarts. The setting is not written before confirmation.
 * Turning off: only the values this extension wrote are removed. The remote proxy makes direct connections for all requests until the server restarts, so an immediate restart is not needed.
 * The relay list is the built-in list of always-relayed domains plus the ones the user added through the setting. It is also sent to the remote host to decide which requests to pass on,
 * but the actual connection is made by this local machine after it checks the list again.
 * Unreachable domains (off the relay list, so the remote host connected directly, and failed) are collected and shown on the setup page. When a new one appears, they are gathered briefly and reported in one notification.
 * On an air-gapped network, many unnecessary connections such as VS Code's own traffic fail as soon as the window opens, so each domain is not reported separately.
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

/** Number of idle tunnel connections to keep open per window. */
const IDLE_LINKS = 4;
/** Wait before retrying after the tunnel is lost or receiving remote events fails. */
const RETRY_MS = 3_000;
/** How long the request to reopen the setup page after a remote server restart stays valid. Generous so that a late reconnect is still covered. */
const SETUP_REOPEN_MAX_AGE_MS = 10 * 60_000;
const RESTART_ACTION = 'Restart Remote Server';
const TURN_ON_ACTION = 'Turn On and Restart';
const SHOW_ACTION = 'Show in Setup';
const QUIET_ACTION = "Don't Show Again";
/** Time to keep collecting after the first unreachable domain is received, before reporting. Groups the failures that occur all at once when a window opens into one notification. */
const BLOCKED_NOTICE_DELAY_MS = 5_000;
/** Number of unreachable domains to show on the setup page. When exceeded, the oldest are dropped. */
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
    /** Fires when the state changes. The setup page redraws. */
    readonly onDidChange = this.changed.event;
    private readonly askedForSetup = new vscode.EventEmitter<void>();
    /** Fires when the user clicks [Show in Setup] in the notification. The setup page opens. */
    readonly onDidAskForSetup = this.askedForSetup.event;
    private readonly disposables: vscode.Disposable[] = [this.changed, this.askedForSetup];
    private current: RelayStatus = { state: 'unsupported', host: undefined, port: undefined, proxy: undefined, message: undefined, busy: false, internet: 'unknown', declined: false, addedDomains: [], blocked: [] };
    private pool: RelayPool | undefined;
    private rules: RelayRule[] = [];
    /** The last unreadable relay list entry written to the log. Avoids repeating the same warning. */
    private lastInvalid = '';
    /** Incremented each time a new connection attempt starts. Keeps an earlier attempt that finishes late from overwriting the state. */
    private generation = 0;
    /** Tunnel failures already reported in this window (hosts). */
    private readonly relayFailures = new Set<string>();
    /** Timer that collects unreachable domains before showing the notification. */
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

    /** Chooses not to use the relay on this host. The setup page does not recommend it again even on an air-gapped network. The turn-on button is left as is. */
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

    /** Re-reads the settings and record, and connects to the remote host if the relay is on. */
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
        // While re-checking the same host, do not clear the earlier check result and unreachable domains. Keeps the setup page from flickering.
        const sameHost = host === this.current.host;
        const internet = sameHost ? this.current.internet : 'unknown';
        const blocked = sameHost ? this.current.blocked : [];
        // Even if the record remains, a missing setting counts as off (after a cleanup on removal and reinstall, for example). Connecting would relay without the setting.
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

    /** While off, checks whether the remote host reaches the destinations on the relay list directly. If the remote extension is not ready, the result is treated as unknown. */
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

    /** Merges the built-in list and the user's domains into rules. Entries that cannot be read are logged (once per entry). */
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

    /** When the relay list changes, updates this machine's rules and sends them to the remote host. Domains that entered the list are removed from the unreachable list. */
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

    /** Receives and handles events from the remote host. Stops when the connection attempt changes. */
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

    /** Adds a domain that was off the relay list, so the remote host connected directly, and could not be reached to the list, gathers briefly, then reports. */
    private noteBlocked(host: string, port: number): void {
        // An event that arrived late, after the domain was added to the list.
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

    /** Reports the unreachable domains not yet reported in one notification. A domain reported once is not reported again. */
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

    /** If this machine could not connect to a domain on the relay list, reports it once in this window. */
    private async reportRelayFailure(host: string, port: number, reason: string): Promise<void> {
        const key = notificationKey(host);
        if (this.relayFailures.has(key)) {
            return;
        }
        this.relayFailures.add(key);
        adapter.showRelayError(`Could not reach ${host}:${port} through this computer. ${reason}`);
    }

    /** Turns on the relay for this window's host. If the remote server must be restarted, confirmation is asked once. */
    async turnOn(): Promise<void> {
        const host = this.current.host;
        await this.changePort(false, `Turn on the internet relay for ${host}?`, TURN_ON_ACTION);
    }

    /** Switches to another port when another program uses the port. */
    async useAnotherPort(): Promise<void> {
        const host = this.current.host;
        await this.changePort(true, `Use another relay port on ${host}?`, RESTART_ACTION);
    }

    /**
     * Has the remote extension choose a port and writes it to the Remote-SSH proxy setting. If the remote server did not start with that port, asks whether to restart before writing,
     * and if the user agrees, writes the setting and restarts right away. If cancelled, the setting is not changed.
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

    /** Turns off the relay for this window's host. */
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

    /** Opens the relay list setting the user adds to. */
    async editDomains(): Promise<void> {
        await adapter.openAdditionalDomainsSetting();
    }

    /** Adds one unreachable domain to the user list. Only ones in the unreachable list are accepted. When the setting changes, it is reflected in the rules and on the remote host. */
    async relayDomain(domain: string): Promise<void> {
        const item = this.current.blocked.find((entry) => entry.domain === domain);
        if (!item?.relayable) {
            return;
        }
        await adapter.addAdditionalDomain(item.domain);
        this.log.info(`relay: added ${item.domain} to ${adapter.ADDITIONAL_DOMAINS_SETTING}`);
    }

    /** True (once) if this window just restarted the remote server for the relay. The setup page reopens to show the result. */
    async takeSetupReopen(): Promise<boolean> {
        const host = this.hostKey();
        return host !== undefined && (await adapter.takeSetupReopen(this.context, host, SETUP_REOPEN_MAX_AGE_MS));
    }

    /** Restarts the remote server to apply the settings. Asks for confirmation. */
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
