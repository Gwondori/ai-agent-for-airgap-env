/**
 * Internet relay contract between the local extension and the remote extension.
 *
 * The remote server starts with `http://127.0.0.1:<port>` as http_proxy and https_proxy, taken from the per-host Remote-SSH proxy setting
 * (`remote.SSH.httpProxy`, `remote.SSH.httpsProxy`). The remote extension opens a proxy on that port, passes domains on the relay list to the local machine
 * through the tunnel, and connects to the rest directly from the remote host.
 *
 * Tunnel: the remote extension opens a tunnel entrance on an arbitrary port of 127.0.0.1 and creates a port forward with vscode.env.asExternalUri.
 * A port forward can only open connections from the local machine toward the remote host, so the local extension opens a few connections to the tunnel entrance in advance (the connection pool),
 * and each time the remote proxy receives a request, it uses one of them exclusively for that request. The local extension refills used connections.
 *
 * Requests and responses are serialized as JSON between extension hosts, so only serializable values are used. This module does not depend on vscode.
 */

/** Command that chooses a fixed port for the relay and records it on the remote host. The request is RelayPrepareRequest and the response is RelayPrepareResult. */
export const RELAY_PREPARE_COMMAND = 'airgapAgentRemote.relayPrepare';

/** Command that checks the relay state of the remote server. The request is RelayStatusRequest and the response is RelayRemoteStatus. */
export const RELAY_STATUS_COMMAND = 'airgapAgentRemote.relayStatus';

/** Command that starts the relay (if already started, only changes the relay list). The request is RelayStartRequest and the response is RelayStartResult. */
export const RELAY_START_COMMAND = 'airgapAgentRemote.relayStart';

/** Command that waits for events on the remote host and receives them (at most RELAY_EVENTS_WAIT_MS). The request is RelayEventsRequest and the response is RelayEvents. */
export const RELAY_EVENTS_COMMAND = 'airgapAgentRemote.relayEvents';

/** Command that stops the relay and clears the remote record. It has no request or response. */
export const RELAY_STOP_COMMAND = 'airgapAgentRemote.relayStop';

/**
 * Command that stops the remote VS Code Server of this window. The response is RelayRestartResult, and the server is stopped shortly after responding.
 * The local extension then reloads the window, and Remote-SSH restarts the server with the new proxy setting.
 * Remote-SSH's own command to stop the server is not used because it turns this window into a local window or stops all of the user's servers.
 */
export const RELAY_RESTART_SERVER_COMMAND = 'airgapAgentRemote.relayRestartServer';

export interface RelayRestartResult {
    /** Process ID of the server to stop. */
    pid: number;
}

/** Maximum time relayEvents waits when there are no new events. Kept short so the command call does not take too long. */
export const RELAY_EVENTS_WAIT_MS = 25_000;

export interface RelayPrepareRequest {
    /** If true, discards the recorded port and picks another (when another program uses that port). If false, the recorded port is used as is if there is one. */
    renew: boolean;
}

export interface RelayPrepareResult {
    /** Port the proxy uses on the remote 127.0.0.1. Recorded in the remote extension storage so the same port is used even after the server restarts. */
    port: number;
}

/**
 * Remote proxy state.
 * - serving: this extension host opens the port and receives requests.
 * - standby: another window (extension host) of the same user opened the port. This one takes over when that window closes.
 * - conflict: another program or another user uses the port. Turn on again with another port.
 * - stopped: the port is not open.
 */
export type RelayProxyState = 'serving' | 'standby' | 'conflict' | 'stopped';

/** Connection destination. */
export interface RelayTarget {
    host: string;
    port: number;
}

/** Upper limit on the number of destinations relayStatus checks at once. */
export const RELAY_PROBE_MAX_TARGETS = 4;

export interface RelayStatusRequest {
    /** Destinations to try connecting to directly from the remote host (at most RELAY_PROBE_MAX_TARGETS). If empty, nothing is checked and internet is unknown. */
    probe: RelayTarget[];
}

/**
 * How the remote server reaches the internet.
 * - direct: the remote host connected directly to at least one of the checked destinations.
 * - blocked: the remote host could not connect directly to any of the checked destinations. Treated as an air-gapped network.
 * - proxy: the remote server started with a proxy other than this relay. Direct connections are not checked.
 * - unknown: not checked.
 */
export type RelayInternet = 'direct' | 'blocked' | 'proxy' | 'unknown';

export interface RelayRemoteStatus {
    /** https_proxy value the remote server received (http_proxy if missing). Both upper and lower case names are checked. */
    envProxy: string | undefined;
    /** The port if envProxy is of the form `http://127.0.0.1:<port>`. */
    envPort: number | undefined;
    /** Port recorded by relayPrepare. */
    recordedPort: number | undefined;
    proxy: RelayProxyState;
    /** Number of idle connections that can be passed through the tunnel. */
    idleConnections: number;
    internet: RelayInternet;
}

export interface RelayStartRequest {
    /** Port chosen when turning on. If the remote server did not start with this port, the relay does not start (the server must be restarted). */
    port: number;
    /** Domain rules to pass through the tunnel (see RelayRules). */
    allowedDomains: string[];
}

export interface RelayStartResult {
    /** Tunnel entrance the local extension connects to (the asExternalUri result, of the form `http://localhost:<port>/`). */
    endpoint: string;
    /** Secret value sent first on each tunnel connection. */
    token: string;
    proxy: RelayProxyState;
}

export interface RelayEventsRequest {
    /** Number of the last event already received. 0 at first. */
    after: number;
}

/**
 * Events on the remote host.
 * - directFailed: the remote host connected directly because the destination is off the relay list, and it failed.
 * - relayFailed: a domain on the relay list was passed through the tunnel, but the local machine could not connect or there was no tunnel.
 * - proxyState: the proxy state changed.
 */
export type RelayEvent =
    | { kind: 'directFailed'; host: string; port: number; reason: string }
    | { kind: 'relayFailed'; host: string; port: number; reason: string }
    | { kind: 'proxyState'; proxy: RelayProxyState };

export interface RelayEvents {
    /** Number to use as after in the next request. */
    next: number;
    events: RelayEvent[];
}

/**
 * Control messages on a tunnel connection. One JSON per line (ending in `\n`). The local extension is the side that opens the connection.
 * 1. Local to remote: RelayHello. The remote host replies with RelayReady if the token matches, otherwise it drops the connection.
 * 2. Remote to local: RelayOpen (when a request arrives). The local side immediately replies with RelayAccepted to confirm receipt (opened false if the destination is off the relay list),
 *    connects to the destination, then replies with RelayOpened. If RelayAccepted does not arrive, the remote host treats the connection as dropped and uses another one.
 * 3. If opened is true, both sides then exchange data frames (RelayFrame). If false, the remote host closes the connection.
 * 4. When cleaning up an idle connection, the local side sends RelayBye and waits for the remote host to close.
 *
 * The VS Code port-forwarding tunnel does not tell the remote host about closes made on the local side, and bytes sent just before closing can be lost
 * (2026-12-23, Remote-SSH; closes on the remote side do reach the local side). So the end is signaled with a frame, and only the remote host closes the tunnel connection.
 */
export interface RelayHello {
    hello: number;
    token: string;
}

export interface RelayReady {
    ready: true;
}

export interface RelayOpen {
    open: { host: string; port: number };
}

export interface RelayAccepted {
    accepted: true;
}

export interface RelayOpened {
    opened: boolean;
    /** Reason when opened is false. */
    error?: string;
}

export interface RelayBye {
    bye: true;
}

/**
 * Data frames exchanged after the connection is open. The header is 1 byte for the kind and 4 bytes (big-endian) for the length, and only data is followed by content of that length.
 * - data: bytes received from the destination (or the client).
 * - end: the sending side has no more data to send. The frames are finished when both sides have sent end.
 * - reset: the sending side's socket closed with an error. The receiving side closes its own socket immediately.
 */
export type RelayFrame = { kind: 'data'; payload: Uint8Array } | { kind: 'end' } | { kind: 'reset' };

export type RelayFrameKind = RelayFrame['kind'];

/** Frame header length (bytes). */
export const RELAY_FRAME_HEADER_BYTES = 5;

/** Maximum content length of one frame (bytes). A longer length is treated as a wire protocol violation. */
export const RELAY_MAX_FRAME_BYTES = 4 * 1024 * 1024;

/** Value of RelayHello.hello. Raised when the message format changes (2: accepted, bye, and data frames). */
export const RELAY_WIRE_VERSION = 2;

/** Maximum length of one control message line (bytes). The connection is dropped if exceeded. */
export const RELAY_MAX_LINE_BYTES = 4096;
