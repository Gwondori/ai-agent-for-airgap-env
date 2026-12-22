/**
 * 원격 프록시의 순수 함수. 프록시 요청 첫머리 해석, 서버 환경변수의 프록시 포트, 접속한 사용자 확인, 고정 포트 후보,
 * 중계 기록과 직접 연결 확인 요청 읽기, 원격 서버 끄기 계획을 다룬다.
 */

import type { RelayTarget } from 'airgap-agent-common/relay';
import { normalizeHost, parseRelayRule } from 'airgap-agent-common/relay-service';

import type { ProcessEntry } from '../core/process/model';

/** 이 확장의 프록시인지 확인할 때 쓰는 경로. 프록시에 직접(origin-form) 보내는 요청이다. */
export const STATUS_PATH = '/.airgap-agent/status';
/** 상태 응답의 agent 값. */
export const STATUS_AGENT = 'airgap-agent';
const HTTP_DEFAULT_PORT = 80;
const MAX_PORT = 65535;
const HEADER_SEPARATOR = ':';
const LINE_BREAK = '\r\n';
/**
 * 프록시 요청에서 빼는 머리글(소문자). 목적지로 넘기지 않거나 다시 쓴다.
 * Host 는 요청 주소의 값으로 바꾸고(RFC 9112 3.2.2), 연결 하나에 요청 하나만 보내도록 Connection 을 다시 쓴다.
 */
const DROPPED_HEADERS = new Set(['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'host']);
const CLOSE_HEADER = 'Connection: close';
/** 프록시 URL 중 이 확장이 쓰는 꼴: http://127.0.0.1:<포트>, 끝의 / 는 있어도 된다. */
const LOCAL_PROXY_URL = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i;
/** 프록시 환경변수. 앞의 것이 우선한다. 도구 대부분이 소문자를 먼저 본다. */
const PROXY_ENV_NAMES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY'];
/** /proc/net/tcp 의 IPv4 루프백 주소(127.0.0.1, 리틀엔디언 16진수). */
const LOOPBACK_V4 = '0100007F';
/** /proc/net/tcp6 의 IPv4 대응 루프백 주소(::ffff:127.0.0.1). */
const LOOPBACK_MAPPED_V6 = '0000000000000000FFFF00000100007F';
const LOCAL_ADDRESS_FIELD = 1;
const REMOTE_ADDRESS_FIELD = 2;
const UID_FIELD = 7;
const HEX_RADIX = 16;
const PORT_HEX_WIDTH = 4;
/** 고정 포트를 고르는 구간. Linux 기본 임시 포트 구간(32768~60999)과 겹치지 않는다. */
const PORT_BAND_START = 20000;
const PORT_BAND_SIZE = 10000;

/**
 * 프록시가 받은 요청의 첫머리를 해석한 결과.
 * - connect: `CONNECT host:port`. 목적지와 바이트를 그대로 주고받는다.
 * - forward: `GET http://host/path` 같은 일반 HTTP 프록시 요청. head 는 목적지에 보낼 첫머리다(경로만 남기고 연결 하나에 요청 하나).
 * - status: 이 확장의 프록시인지 묻는 요청.
 * - invalid: 처리할 수 없는 요청.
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

/** `host:port` 나 `[v6]:port` 를 나눈다. 포트가 없으면 defaultPort. */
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

/** 요청 첫머리(빈 줄 앞까지)를 해석한다. */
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

/** 서버 환경변수에서 프록시 값을 고른다. */
export function proxyFromEnv(env: Record<string, string | undefined>): string | undefined {
    for (const name of PROXY_ENV_NAMES) {
        const value = env[name];
        if (value) {
            return value;
        }
    }
    return undefined;
}

/** 프록시 값이 이 확장이 쓰는 꼴(`http://127.0.0.1:<포트>`)이면 그 포트. */
export function localProxyPort(value: string | undefined): number | undefined {
    const match = value ? LOCAL_PROXY_URL.exec(value.trim()) : null;
    return match ? parsePort(match[1]) : undefined;
}

function hexPort(port: number): string {
    return port.toString(HEX_RADIX).toUpperCase().padStart(PORT_HEX_WIDTH, '0');
}

/**
 * /proc/net/tcp(또는 tcp6) 내용에서 루프백 연결의 주인 uid 를 찾는다.
 * clientPort 는 접속한 쪽의 포트, serverPort 는 프록시 포트다. 찾지 못하면 undefined.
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
 * 고정 포트 후보. 사용자(uid)마다 다른 곳에서 시작해 PORT_BAND 안을 차례로 돈다.
 * 임시 포트 구간(/proc/sys/net/ipv4/ip_local_port_range 내용)과 겹치는 포트는 뺀다. 내용을 모르면 빼지 않는다.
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
 * 원격 확장 저장소에 둔 중계 기록(relay.json). 같은 원격 서버의 모든 창이 같이 쓴다.
 * - port: 켠 포트. 원격 서버가 이 포트로 시작했으면 프록시를 열고 터널로 넘긴다.
 * - off: 껐지만 지금 원격 서버가 아직 쓰는 포트. 서버를 다시 시작할 때까지 프록시를 열어 두고 모두 직접 연결한다.
 */
export interface RelayRecord {
    port: number | undefined;
    off: number | undefined;
}

function recordPort(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT ? value : undefined;
}

/** relay.json 내용을 읽는다. 읽을 수 없으면 빈 기록. */
export function parseRelayRecord(text: string | undefined): RelayRecord {
    try {
        const value = JSON.parse(text ?? '') as unknown;
        const item = typeof value === 'object' && value !== null ? (value as { port?: unknown; off?: unknown }) : {};
        return { port: recordPort(item.port), off: recordPort(item.off) };
    } catch {
        return { port: undefined, off: undefined };
    }
}

/** relayStatus 요청의 확인 목적지를 읽는다. 잘못된 항목은 버리고 최대 max 개만 받는다. */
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

/** VS Code Server 본체의 실행 파일 이름. 확장 호스트의 부모가 이것이어야 끈다. */
const SERVER_MAIN_SCRIPT = 'server-main.js';
/** Remote-SSH 가 원격에 띄우는 VS Code CLI(exec server)의 하위 명령과, 그 CLI 를 띄운 설치 스크립트 셸을 가리키는 인자. */
const COMMAND_SHELL_ARGUMENT = 'command-shell';
const PARENT_PROCESS_ARGUMENT = '--parent-process-id';
/** CLI 의 데이터 폴더 인자. 그 CLI 가 띄우는 서버는 이 폴더의 servers/ 아래에 있다. */
const CLI_DATA_DIR_ARGUMENT = '--cli-data-dir';
/** server-main 에서 CLI 까지 거슬러 올라갈 최대 단계(server-main ← bin/code-server ← CLI). */
const MAX_SERVER_ANCESTORS = 4;
/**
 * 끌 수 있는 가장 작은 pid·그룹 ID. 0 과 1 은 끄지 않는다. kill(0) 은 자기 그룹 전체에, kill(-1) 은 보낼 수 있는 모든 프로세스에 신호를 보내고,
 * pid 1 은 init 이다.
 */
export const MIN_STOP_TARGET = 2;

/**
 * 명령줄 인자가 VS Code Server 본체(`node [옵션...] .../out/server-main.js ...`)이면 true.
 * 실행 파일 다음에 처음 나오는 옵션이 아닌 인자(실행할 스크립트)만 본다.
 */
export function isServerMain(args: readonly string[]): boolean {
    const script = args.slice(1).find((arg) => !arg.startsWith('-'));
    if (script === undefined) {
        return false;
    }
    return script === SERVER_MAIN_SCRIPT || script.endsWith(`/${SERVER_MAIN_SCRIPT}`) || script.endsWith(`\\${SERVER_MAIN_SCRIPT}`);
}

/** VS Code CLI 의 exec server(`code-<commit> command-shell ...`)인지. */
export function isCommandShell(args: readonly string[]): boolean {
    return args.slice(1).includes(COMMAND_SHELL_ARGUMENT);
}

/** 인자 목록에서 `<name> <값>` 또는 `<name>=<값>` 의 값. 없으면 undefined. */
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

/** CLI 인자의 `--parent-process-id <pid>`(또는 `=<pid>`) 값. 없으면 undefined. */
export function parentProcessArgument(args: readonly string[]): number | undefined {
    const value = argumentValue(args, PARENT_PROCESS_ARGUMENT);
    return value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** CLI 가 이 서버 실행 파일을 띄우는 설치인지. 서버 실행 파일이 CLI 데이터 폴더 아래에 있으면 true. */
export function cliOwnsServer(cliArgs: readonly string[], serverExecutable: string): boolean {
    const dir = argumentValue(cliArgs, CLI_DATA_DIR_ARGUMENT)?.replace(/[\\/]+$/, '');
    return dir !== undefined && dir !== '' && (serverExecutable.startsWith(`${dir}/`) || serverExecutable.startsWith(`${dir}\\`));
}

/** 서버를 다시 시작하기 위해 끌 프로세스. */
export interface ServerStopPlan {
    /** 하나씩 끌 프로세스. */
    pids: number[];
    /** 그룹째 끌 프로세스 그룹. SSH 세션 하나(설치 스크립트를 실행한 셸)와 그 아래 프로세스다. */
    groups: number[];
}

/**
 * 이 창의 VS Code Server 를 새 환경으로 다시 시작하려면 끌 프로세스를 정한다. serverPid 가 server-main 이 아니면 undefined.
 *
 * Remote-SSH(exec server 방식)는 SSH 세션마다 설치 스크립트 셸을 띄우고, 그 셸이 CLI(command-shell)를, CLI 가 서버를 띄운다.
 * 서버 환경은 CLI 에서, CLI 환경은 설치 스크립트에서 오므로 서버만 끄면 살아 있는 CLI 가 옛 환경으로 다시 띄운다.
 * 또 PC 의 Remote-SSH 로컬 연결 서버가 살아 있으면 설치를 건너뛰고 그 연결을 다시 쓴다. 그 연결의 원격 쪽은 표준 입력으로 명령을 기다리는
 * 셸(`ssh <호스트> bash`)이라 설치 스크립트 셸만 끝나도 남는다. 그래서 같은 실행 파일의 CLI 마다, 그 CLI 를 띄운 설치 스크립트 셸이 속한
 * 프로세스 그룹(SSH 세션 하나)을 끈다. 세션이 끝나면 PC 의 SSH 연결과 로컬 연결 서버가 끝나고, 다시 연결할 때 새 설정으로 설치 스크립트가 돈다.
 * 같은 설치의 CLI 는 서버의 조상인 CLI 와 실행 파일이 같거나, --cli-data-dir 가 서버 실행 파일을 품는 CLI 다. 서버를 띄운 세션이 끝나도 서버는
 * 남고(부모가 init 으로 바뀜) 다음 연결은 새 세션의 CLI 가 그 서버를 다시 쓰므로, 조상에 CLI 가 없어도 이 방법으로 찾는다.
 * 설치 스크립트 셸은 CLI 의 --parent-process-id 가 가리키고 실제 부모이며 시스템 프로세스(pid·그룹 0·1)가 아닐 때만 인정한다.
 * 그룹은 그 셸 자신이나 바로 위 부모가 이끌 때만 끈다.
 * 그렇지 않으면 그 셸과 자식만 끈다. 같은 설치의 CLI 가 없으면(설치 스크립트가 서버를 바로 띄우는 방식) 서버만 끈다.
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
        // 그룹이 0·1 인 프로세스(init, WSL 의 /init 등 시스템 프로세스)는 설치 스크립트 셸로 보지 않는다.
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

/** 프록시가 직접 답할 때 쓰는 짧은 HTTP 응답. 응답 뒤 연결을 닫는다. */
export function plainResponse(status: number, reason: string, body: string, contentType = 'text/plain; charset=utf-8'): string {
    const length = new TextEncoder().encode(body).length;
    return [`HTTP/1.1 ${status} ${reason}`, `Content-Type: ${contentType}`, `Content-Length: ${length}`, CLOSE_HEADER, '', body].join(LINE_BREAK);
}

/** CONNECT 를 받아들였다는 응답. */
export const CONNECT_ESTABLISHED = `HTTP/1.1 200 Connection Established${LINE_BREAK}${LINE_BREAK}`;
