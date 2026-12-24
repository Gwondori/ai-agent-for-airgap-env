/**
 * Pure functions of the remote proxy: parsing the head of a proxy request, the proxy port in the server environment variables, checking the connecting user, candidate fixed ports,
 * reading the relay record and direct connection check requests, and the plan for stopping the remote server.
 */

import type { RelayTarget } from 'airgap-agent-common/relay';
import { normalizeHost, parseRelayRule } from 'airgap-agent-common/relay-service';

import type { ProcessEntry } from '../core/process/model';

/** Path used to check whether a proxy is this extension's. A request sent directly to the proxy (origin-form). */
export const STATUS_PATH = '/.airgap-agent/status';
/** `agent` value of the status response. */
export const STATUS_AGENT = 'airgap-agent';
const HTTP_DEFAULT_PORT = 80;
const MAX_PORT = 65535;
const HEADER_SEPARATOR = ':';
const LINE_BREAK = '\r\n';
/**
 * Headers (lowercase) removed from a proxy request. They are either not passed to the destination or rewritten.
 * `Host` is replaced with the value from the request address (RFC 9112 3.2.2), and `Connection` is rewritten so that only one request is sent per connection.
 */
const DROPPED_HEADERS = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'host']);
const CLOSE_HEADER = 'Connection: close';
/** Proxy URL shape used by this extension: `http://127.0.0.1:<port>`. A trailing `/` is allowed. */
const LOCAL_PROXY_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i;
/** Proxy environment variables. Earlier ones take priority. Most tools look at the lowercase ones first. */
const PROXY_ENV_NAMES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];
/** IPv4 loopback address in /proc/net/tcp (127.0.0.1, little-endian hex). */
const LOOPBACK_V4 = '0100007F';
/** IPv4-mapped loopback address in /proc/net/tcp6 (::ffff:127.0.0.1). */
const LOOPBACK_MAPPED_V6 = '0000000000000000FFFF00000100007F';
const LOCAL_ADDRESS_FIELD = 1;
const REMOTE_ADDRESS_FIELD = 2;
const UID_FIELD = 7;
const HEX_RADIX = 16;
const PORT_HEX_WIDTH = 4;
/** Range from which fixed ports are chosen. Does not overlap the default Linux ephemeral port range (32768-60999). */
const PORT_BAND_START = 20000;
const PORT_BAND_SIZE = 10000;

/**
 * Result of parsing the head of a request received by the proxy.
 * - connect: `CONNECT host:port`. Bytes are exchanged with the destination as is.
 * - forward: a plain HTTP proxy request such as `GET http://host/path`. `head` is the head to send to the destination (only the path remains, one request per connection).
 * - status: a request asking whether this is this extension's proxy.
 * - invalid: a request that cannot be handled.
 */
export type ProxyRequest =
    | { kind: 'connect'; host: string; port: number }
    | { kind: 'forward'; host: string; port: number; head: string }
    | { kind: 'status' }
    | { kind: 'invalid'; reason: string };

function parsePort(text: string): number | undefined {
    if (!/^\d{1,5}$/.test(text)) {
        return undefined;
    }
    const port = Number.parseInt(text, 10);
    return port >= 1 && port <= MAX_PORT ? port : undefined;
}

/** Splits `host:port` or `[v6]:port`. `defaultPort` if there is no port. */
export function splitHostPort(authority: string, defaultPort: number | undefined): { host: string; port: number } | undefined {
    let host: string;
    let portText: string | undefined;
    if (authority.startsWith('[')) {
        const close = authority.indexOf(']');
        if (close === -1) {
            return undefined;
        }
        host = authority.slice(1, close);
        const after = authority.slice(close + 1);
        if (after !== '' && !after.startsWith(HEADER_SEPARATOR)) {
            return undefined;
        }
        portText = after === '' ? undefined : after.slice(1);
    } else {
        const colon = authority.lastIndexOf(HEADER_SEPARATOR);
        host = colon === -1 ? authority : authority.slice(0, colon);
        portText = colon === -1 ? undefined : authority.slice(colon + 1);
    }
    const port = portText === undefined ? defaultPort : parsePort(portText);
    const name = normalizeHost(host);
    return port === undefined || name === '' || /[\s/@]/.test(name) ? undefined : { host: name, port };
}

/** Parses the request head (up to the blank line). */
export function parseProxyHead(head: string): ProxyRequest {
    const lines = head.split(LINE_BREAK);
    const parts = lines[0].split(' ');
    if (parts.length !== 3 || !parts[2].startsWith('HTTP/1.')) {
        return { kind: 'invalid', reason: 'not an HTTP/1 request' };
    }
    const [method, target, version] = parts;
    if (method === 'CONNECT') {
        const destination = splitHostPort(target, undefined);
        return destination ? { kind: 'connect', ...destination } : { kind: 'invalid', reason: `bad CONNECT target ${target}` };
    }
    if (target === STATUS_PATH && method === 'GET') {
        return { kind: 'status' };
    }
    let url: URL;
    try {
        url = new URL(target);
    } catch {
        return { kind: 'invalid', reason: `not a proxy request: ${method} ${target}` };
    }
    if (url.protocol !== 'http:') {
        return { kind: 'invalid', reason: `unsupported scheme ${url.protocol}` };
    }
    const destination = splitHostPort(url.host, HTTP_DEFAULT_PORT);
    if (!destination) {
        return { kind: 'invalid', reason: `bad target ${target}` };
    }
    const headers = lines.slice(1).filter((line) => line !== '' && !DROPPED_HEADERS.has(line.slice(0, line.indexOf(HEADER_SEPARATOR)).trim().toLowerCase()));
    headers.unshift(`Host: ${url.host}`);
    const requestLine = `${method} ${url.pathname}${url.search} ${version}`;
    return { kind: 'forward', ...destination, head: [requestLine, ...headers, CLOSE_HEADER, '', ''].join(LINE_BREAK) };
}

/** Picks the proxy value from the server environment variables. */
export function proxyFromEnv(env: Record<string, string | undefined>): string | undefined {
    for (const name of PROXY_ENV_NAMES) {
        const value = env[name];
        if (value) {
            return value;
        }
    }
    return undefined;
}

/** The port if the proxy value has the shape this extension uses (`http://127.0.0.1:<port>`). */
export function localProxyPort(value: string | undefined): number | undefined {
    const match = value ? LOCAL_PROXY_URL.exec(value.trim()) : null;
    return match ? parsePort(match[1]) : undefined;
}

function hexPort(port: number): string {
    return port.toString(HEX_RADIX).toUpperCase().padStart(PORT_HEX_WIDTH, '0');
}

/**
 * Finds the owner uid of a loopback connection from the content of /proc/net/tcp (or tcp6).
 * `clientPort` is the port of the connecting side and `serverPort` is the proxy port. undefined if not found.
 */
export function findSocketUid(table: string, clientPort: number, serverPort: number): number | undefined {
    const local = new Set([`${LOOPBACK_V4}:${hexPort(clientPort)}`, `${LOOPBACK_MAPPED_V6}:${hexPort(clientPort)}`]);
    const remote = new Set([`${LOOPBACK_V4}:${hexPort(serverPort)}`, `${LOOPBACK_MAPPED_V6}:${hexPort(serverPort)}`]);
    for (const line of table.split('\n').slice(1)) {
        const fields = line.trim().split(/\s+/);
        if (fields.length <= UID_FIELD) {
            continue;
        }
        if (local.has(fields[LOCAL_ADDRESS_FIELD].toUpperCase()) && remote.has(fields[REMOTE_ADDRESS_FIELD].toUpperCase())) {
            const uid = Number.parseInt(fields[UID_FIELD], 10);
            return Number.isInteger(uid) ? uid : undefined;
        }
    }
    return undefined;
}

/**
 * Candidate fixed ports. Starts at a different place for each user (uid) and goes through `PORT_BAND` in order.
 * Ports that overlap the ephemeral port range (content of /proc/sys/net/ipv4/ip_local_port_range) are excluded. If the content is unknown, nothing is excluded.
 */
export function portCandidates(ephemeralRange: string | undefined, uid: number, count: number): number[] {
    const bounds = ephemeralRange?.trim().split(/\s+/).map((text) => Number.parseInt(text, 10));
    const [low, high] = bounds && bounds.length === 2 && bounds.every(Number.isInteger) ? bounds : [Number.NaN, Number.NaN];
    const start = Math.abs(uid) % PORT_BAND_SIZE;
    const result: number[] = [];
    for (let step = 0; step < PORT_BAND_SIZE && result.length < count; step += 1) {
        const port = PORT_BAND_START + ((start + step) % PORT_BAND_SIZE);
        if (!(port >= low && port <= high)) {
            result.push(port);
        }
    }
    return result;
}

/**
 * Relay record (relay.json) kept in the remote extension storage. Shared by all windows of the same remote server.
 * - port: the port that was turned on. If the remote server started with this port, the proxy is opened and requests are passed to the tunnel.
 * - off: the port that was turned off but is still used by the remote server. The proxy stays open until the server restarts, and everything connects directly.
 */
export interface RelayRecord {
    port: number | undefined;
    off: number | undefined;
}

function recordPort(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT ? value : undefined;
}

/** Reads the content of relay.json. Empty record if it cannot be read. */
export function parseRelayRecord(text: string | undefined): RelayRecord {
    try {
        const value = JSON.parse(text ?? '') as unknown;
        const item = typeof value === 'object' && value !== null ? (value as { port?: unknown; off?: unknown }) : {};
        return { port: recordPort(item.port), off: recordPort(item.off) };
    } catch {
        return { port: undefined, off: undefined };
    }
}

/** Reads the check destinations of a `relayStatus` request. Invalid entries are dropped and at most `max` are accepted. */
export function parseProbeTargets(request: unknown, max: number): RelayTarget[] {
    const probe = typeof request === 'object' && request !== null ? (request as { probe?: unknown }).probe : undefined;
    if (!Array.isArray(probe)) {
        return [];
    }
    const targets: RelayTarget[] = [];
    for (const item of probe) {
        const { host, port } = (typeof item === 'object' && item !== null ? item : {}) as { host?: unknown; port?: unknown };
        const rule = typeof host === 'string' ? parseRelayRule(host) : undefined;
        const targetPort = recordPort(port);
        if (rule && !rule.subdomains && targetPort !== undefined && targets.length < max) {
            targets.push({ host: rule.host, port: targetPort });
        }
    }
    return targets;
}

/** Executable name of the VS Code Server itself. The parent of the extension host must be this for the server to be stopped. */
const SERVER_MAIN_SCRIPT = 'server-main.js';
/** Arguments identifying the subcommand of the VS Code CLI (exec server) that Remote-SSH starts on the remote host, and the install script shell that started that CLI. */
const COMMAND_SHELL_ARGUMENT = 'command-shell';
const PARENT_PROCESS_ARGUMENT = '--parent-process-id';
/** Data folder argument of the CLI. The server the CLI starts is under `servers/` of this folder. */
const CLI_DATA_DIR_ARGUMENT = '--cli-data-dir';
/** Maximum number of steps to go up from server-main to the CLI (server-main <- bin/code-server <- CLI). */
const MAX_SERVER_ANCESTORS = 4;
/**
 * Smallest pid or group ID that may be stopped. 0 and 1 are never stopped. kill(0) signals the whole own group and kill(-1) signals every process that can receive the signal,
 * and pid 1 is init.
 */
export const MIN_STOP_TARGET = 2;

/**
 * True if the command line arguments are the VS Code Server itself (`node [options...] .../out/server-main.js ...`).
 * Only the first non-option argument after the executable (the script to run) is checked.
 */
export function isServerMain(args: readonly string[]): boolean {
    const script = args.slice(1).find((arg) => !arg.startsWith('-'));
    if (script === undefined) {
        return false;
    }
    return script === SERVER_MAIN_SCRIPT || script.endsWith(`/${SERVER_MAIN_SCRIPT}`) || script.endsWith(`\\${SERVER_MAIN_SCRIPT}`);
}

/** Whether it is the exec server of the VS Code CLI (`code-<commit> command-shell ...`). */
export function isCommandShell(args: readonly string[]): boolean {
    return args.slice(1).includes(COMMAND_SHELL_ARGUMENT);
}

/** Value of `<name> <value>` or `<name>=<value>` in the argument list. undefined if missing. */
function argumentValue(args: readonly string[], name: string): string | undefined {
    for (let i = 0; i < args.length; i++) {
        if (args[i] === name) {
            return args[i + 1];
        }
        if (args[i].startsWith(`${name}=`)) {
            return args[i].slice(name.length + 1);
        }
    }
    return undefined;
}

/** Value of `--parent-process-id <pid>` (or `=<pid>`) in the CLI arguments. undefined if missing. */
export function parentProcessArgument(args: readonly string[]): number | undefined {
    const value = argumentValue(args, PARENT_PROCESS_ARGUMENT);
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Whether the CLI is an installation that starts this server executable. True if the server executable is under the CLI data folder. */
export function cliOwnsServer(cliArgs: readonly string[], serverExecutable: string): boolean {
    const dir = argumentValue(cliArgs, CLI_DATA_DIR_ARGUMENT)?.replace(/[\\/]+$/, '');
    return dir !== undefined && dir !== '' && (serverExecutable.startsWith(`${dir}/`) || serverExecutable.startsWith(`${dir}\\`));
}

/** Processes to stop in order to restart the server. */
export interface ServerStopPlan {
    /** Processes to stop one by one. */
    pids: number[];
    /** Process groups to stop as a whole. One SSH session (the shell that ran the install script) and the processes under it. */
    groups: number[];
}

/**
 * Decides the processes to stop so that the VS Code Server of this window can restart with a new environment. undefined if `serverPid` is not server-main.
 *
 * Remote-SSH (exec server mode) starts an install script shell for each SSH session, the shell starts the CLI (command-shell), and the CLI starts the server.
 * The server environment comes from the CLI and the CLI environment comes from the install script, so if only the server is stopped, a live CLI restarts it with the old environment.
 * Also, if the Remote-SSH local connection server on the local machine is alive, it skips the install and reuses that connection. The remote side of that connection is a shell
 * waiting for commands on standard input (`ssh <host> bash`), so it survives even if only the install script shell ends. Therefore, for each CLI with the same executable, the process
 * group (one SSH session) that holds the install script shell that started the CLI is stopped. When the session ends, the SSH connection from the local machine and the local connection server end, and the install script runs with the new settings on reconnect.
 * A CLI of the same installation is one whose executable is the same as the CLI that is an ancestor of the server, or whose `--cli-data-dir` contains the server executable. Even if the session that started the server ends, the server
 * stays (its parent becomes init) and the CLI of a new session reuses that server on the next connection, so this method finds it even when there is no CLI among the ancestors.
 * An install script shell is accepted only if the CLI's `--parent-process-id` points to it, it is the real parent, and it is not a system process (pid or group 0 or 1).
 * The group is stopped only when that shell itself or its direct parent leads it.
 * Otherwise only that shell and its children are stopped. If there is no CLI of the same installation (the install script starts the server directly), only the server is stopped.
 */
export function planServerStop(serverPid: number, table: readonly ProcessEntry[]): ServerStopPlan | undefined {
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    const server = byPid.get(serverPid);
    if (!server || serverPid < MIN_STOP_TARGET || !isServerMain(server.args)) {
        return undefined;
    }
    const pids = new Set<number>([serverPid]);
    const groups = new Set<number>();
    let shell: ProcessEntry | undefined;
    let current: ProcessEntry | undefined = server;
    for (let i = 0; i < MAX_SERVER_ANCESTORS && current; i++) {
        current = byPid.get(current.parentPid);
        if (current && isCommandShell(current.args)) {
            shell = current;
            break;
        }
    }
    const executable = shell?.args[0];
    const serverExecutable = server.args[0] ?? '';
    for (const cli of table) {
        if (cli.pid < MIN_STOP_TARGET || !isCommandShell(cli.args) || (cli.args[0] !== executable && !cliOwnsServer(cli.args, serverExecutable))) {
            continue;
        }
        pids.add(cli.pid);
        const owner = byPid.get(parentProcessArgument(cli.args) ?? 0);
        // Processes whose group is 0 or 1 (init, system processes such as /init on WSL) are not treated as an install script shell.
        if (!owner || owner.pid < MIN_STOP_TARGET || owner.groupId < MIN_STOP_TARGET || owner.pid !== cli.parentPid) {
            continue;
        }
        if (owner.groupId === owner.pid || (owner.groupId === owner.parentPid && byPid.has(owner.groupId))) {
            groups.add(owner.groupId);
            continue;
        }
        pids.add(owner.pid);
        for (const child of table) {
            if (child.parentPid === owner.pid && child.pid >= MIN_STOP_TARGET) {
                pids.add(child.pid);
            }
        }
    }
    return { pids: [...pids], groups: [...groups] };
}

/** Short HTTP response used when the proxy answers directly. The connection is closed after the response. */
export function plainResponse(status: number, reason: string, body: string, contentType = 'text/plain; charset=utf-8'): string {
    const length = new TextEncoder().encode(body).length;
    return [`HTTP/1.1 ${status} ${reason}`, `Content-Type: ${contentType}`, `Content-Length: ${length}`, CLOSE_HEADER, '', body].join(LINE_BREAK);
}

/** Response saying CONNECT was accepted. */
export const CONNECT_ESTABLISHED = `HTTP/1.1 200 Connection Established${LINE_BREAK}${LINE_BREAK}`;
