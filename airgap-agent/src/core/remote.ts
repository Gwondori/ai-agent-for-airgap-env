/*
 * 원격 폴더 공용 모델과 순수 함수. vscode 에 의존하지 않는다.
 */

/** VS Code 가 원격 창의 폴더에 쓰는 URI 스킴. */
export const REMOTE_SCHEME = 'vscode-remote';

/** 원격 창이 연 폴더 하나. */
export interface RemoteFolder {
    /** 원격 연결 이름. 예: `ssh-remote+my-host`. */
    authority: string;
    /** 원격 폴더의 POSIX 절대경로. */
    path: string;
}

/** Remote-SSH 연결 이름의 종류. 다른 종류는 이름 뒤에 종류를 붙여 보여 준다. */
const SSH_REMOTE_KIND = 'ssh-remote';
const AUTHORITY_SEPARATOR = '+';
/** Remote-SSH 가 사용자·포트가 들어간 호스트를 16진수 JSON 으로 적은 연결 이름. */
const HEX_TEXT = /^(?:[0-9a-f]{2})+$/i;
const HEX_RADIX = 16;

/** 두 원격 폴더가 같은 연결 이름을 쓰는지. 대소문자를 구분하지 않는다. */
export function sameRemoteHost(a: RemoteFolder, b: RemoteFolder): boolean {
    return a.authority.toLowerCase() === b.authority.toLowerCase();
}

/** 두 원격 폴더가 같은지. 연결 이름은 대소문자를 구분하지 않고, 경로는 그대로 비교한다. */
export function sameRemoteFolder(a: RemoteFolder, b: RemoteFolder): boolean {
    return sameRemoteHost(a, b) && a.path === b.path;
}

/** 화면에 보여 줄 원격 호스트 이름. `ssh-remote+my-host` 는 `my-host` 로, 16진수 JSON 은 `user@host` 로 바꾼다. */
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
