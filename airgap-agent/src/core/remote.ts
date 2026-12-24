/*
 * Shared model and pure functions for remote folders. Does not depend on vscode.
 */

/** URI scheme VS Code uses for folders in a remote window. */
export const REMOTE_SCHEME = 'vscode-remote';

/** One folder opened by a remote window. */
export interface RemoteFolder {
    /** Remote connection name. Example: `ssh-remote+my-host`. */
    authority: string;
    /** POSIX absolute path of the remote folder. */
    path: string;
}

/** Kind of Remote-SSH connection name. Other kinds are shown with the kind appended to the name. */
const SSH_REMOTE_KIND = 'ssh-remote';
const AUTHORITY_SEPARATOR = '+';
/** Connection name where Remote-SSH wrote the host including user and port as hex-encoded JSON. */
const HEX_TEXT = /^(?:[0-9a-f]{2})+$/i;
const HEX_RADIX = 16;

/** Whether two remote folders use the same connection name. Case-insensitive. */
export function sameRemoteHost(a: RemoteFolder, b: RemoteFolder): boolean {
    return a.authority.toLowerCase() === b.authority.toLowerCase();
}

/** Whether two remote folders are the same. Connection names are compared case-insensitively and paths as is. */
export function sameRemoteFolder(a: RemoteFolder, b: RemoteFolder): boolean {
    return sameRemoteHost(a, b) && a.path === b.path;
}

/** Remote host name to display. `ssh-remote+my-host` becomes `my-host`, and hex-encoded JSON becomes `user@host`. */
export function hostLabel(authority: string): string {
    const at = authority.indexOf(AUTHORITY_SEPARATOR);
    if (at === -1) {
        return authority;
    }
    const kind = authority.slice(0, at);
    const name = decodeHostName(authority.slice(at + AUTHORITY_SEPARATOR.length));
    return kind === SSH_REMOTE_KIND ? name : `${name} (${kind})`;
}

function decodeHostName(name: string): string {
    if (!HEX_TEXT.test(name)) {
        return name;
    }
    try {
        const bytes = Uint8Array.from(name.match(/../g) ?? [], (pair) => Number.parseInt(pair, HEX_RADIX));
        const value = JSON.parse(new TextDecoder().decode(bytes)) as { hostName?: unknown; user?: unknown };
        if (typeof value.hostName !== 'string') {
            return name;
        }
        return typeof value.user === 'string' && value.user ? `${value.user}@${value.hostName}` : value.hostName;
    } catch {
        return name;
    }
}
