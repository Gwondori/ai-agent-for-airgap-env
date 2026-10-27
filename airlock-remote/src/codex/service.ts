/**
 * 원격 Codex 준비 로직. 순수 함수로만 구성하여 프로세스와 파일시스템 없이 테스트한다.
 *
 * 원격에는 공식 Codex 확장과 같은 버전의 Codex 번들을 ~/.airlock/codex/<확장 버전>/<binDir>/ 에 두고,
 * exec-server 를 루프백(127.0.0.1)에 토큰 인증으로 띄운다. 로컬에서는 VS Code 포트 전달로 접속한다.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { CODEX_PROTOCOL_VERSION } from 'airlock-common/codex';
import type { CodexRequest, CodexTarget } from 'airlock-common/codex';

/** 원격 홈 아래 airlock 디렉터리와 Codex 디렉터리. */
const AIRLOCK_DIR = '.airlock';
const CODEX_DIR = 'codex';
/** 실행 중인 exec-server 의 pid 파일 디렉터리. */
const RUN_DIR = 'run';
/** 올리는 압축 파일 확장자. */
const ARCHIVE_EXTENSION = '.tar.gz';
/** 번들 안의 Codex 실행 파일 이름. */
const CODEX_EXECUTABLE = 'codex';
/** pid 파일 확장자. 파일 이름은 그 exec-server 를 띄운 확장 호스트의 pid 다. */
const PID_FILE_EXTENSION = '.pid';
/** 확장 버전 형식. 경로에 쓰이므로 영숫자와 . + - 만 허용한다. */
const EXTENSION_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const PARENT_SEGMENT = '..';

/** exec-server 를 루프백의 빈 포트에 띄우는 주소. 실제 포트는 stdout 첫 줄로 알려준다. */
const EXEC_SERVER_LISTEN_URL = 'ws://127.0.0.1:0';
/** exec-server 가 stdout 에 알리는 주소 형식. */
const LISTEN_URL_PATTERN = /ws:\/\/127\.0\.0\.1:(\d+)/;
const HASH_ALGORITHM = 'sha256';

/** VS Code 포트 전달 주소의 스킴을 WebSocket 스킴으로 바꾸는 표. */
const WEBSOCKET_SCHEMES: Readonly<Record<string, string>> = { 'http:': 'ws:', 'https:': 'wss:' };

/**
 * process.platform·arch 와 공식 Codex 확장의 VSIX 플랫폼·번들 디렉터리 이름의 대응.
 * Linux 는 확장 26.1007.21434, macOS 는 26.1007.21434(arm64)와 26.1021.22027(x64) VSIX 에서 확인했다.
 * 원격은 POSIX(Linux, macOS)만 지원한다. 로컬은 macOS·Linux·Windows 어느 것이든 된다.
 */
const TARGETS: Readonly<Record<string, CodexTarget>> = {
    'linux-x64': { vsixTarget: 'linux-x64', binDir: 'linux-x86_64' },
    'linux-arm64': { vsixTarget: 'linux-arm64', binDir: 'linux-aarch64' },
    'darwin-arm64': { vsixTarget: 'darwin-arm64', binDir: 'macos-aarch64' },
    'darwin-x64': { vsixTarget: 'darwin-x64', binDir: 'macos-x86_64' },
};

/** 원격 Codex 파일 위치. 모두 POSIX 절대경로다. */
export interface CodexPaths {
    /** 번들 디렉터리. */
    installDir: string;
    /** 번들 안의 codex 실행 파일. */
    executable: string;
    /** airlock 이 압축 파일을 올리는 경로. */
    uploadPath: string;
}

/** 원격 플랫폼에 맞는 Codex 번들을 반환한다. 지원하지 않으면 undefined. */
export function codexTargetFor(platform: string, arch: string): CodexTarget | undefined {
    return TARGETS[`${platform}-${arch}`];
}

/** 다른 확장 호스트에서 받은 Codex 요청을 검증한다. 문제가 있으면 오류 메시지를 반환한다. */
export function validateCodexRequest(raw: unknown): CodexRequest | string {
    if (typeof raw !== 'object' || raw === null) {
        return 'request must be an object';
    }
    const request = raw as Partial<CodexRequest>;
    if (request.version !== CODEX_PROTOCOL_VERSION) {
        return `unsupported codex protocol version ${String(request.version)} (expected ${CODEX_PROTOCOL_VERSION})`;
    }
    const extensionVersion = request.extensionVersion;
    if (typeof extensionVersion !== 'string' || !EXTENSION_VERSION_PATTERN.test(extensionVersion) || extensionVersion.includes(PARENT_SEGMENT)) {
        return `invalid extension version ${String(extensionVersion)}`;
    }
    return { version: request.version, extensionVersion };
}

/** 확장 버전과 번들에 해당하는 원격 파일 위치를 계산한다. */
export function codexPaths(home: string, extensionVersion: string, target: CodexTarget): CodexPaths {
    const versionDir = posix.join(home, AIRLOCK_DIR, CODEX_DIR, extensionVersion);
    const installDir = posix.join(versionDir, target.binDir);
    return { installDir, executable: posix.join(installDir, CODEX_EXECUTABLE), uploadPath: `${installDir}${ARCHIVE_EXTENSION}` };
}

/** exec-server pid 파일 디렉터리. */
export function runDir(home: string): string {
    return posix.join(home, AIRLOCK_DIR, CODEX_DIR, RUN_DIR);
}

/** 확장 호스트 pid 로 pid 파일 이름을 만든다. */
export function pidFileName(ownerPid: number): string {
    return `${ownerPid}${PID_FILE_EXTENSION}`;
}

/** pid 파일 이름에서 확장 호스트 pid 를 꺼낸다. 형식이 다르면 undefined. */
export function ownerPidOf(fileName: string): number | undefined {
    if (!fileName.endsWith(PID_FILE_EXTENSION)) {
        return undefined;
    }
    const pid = Number(fileName.slice(0, -PID_FILE_EXTENSION.length));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** 토큰의 SHA-256 hex. exec-server 에는 토큰 대신 이 값을 넘겨 프로세스 인자에 토큰이 남지 않게 한다. */
export function tokenSha256(token: string): string {
    return createHash(HASH_ALGORITHM).update(token).digest('hex');
}

/** exec-server 실행 인자. */
export function execServerArgs(tokenHash: string): string[] {
    return ['exec-server', '--listen', EXEC_SERVER_LISTEN_URL, '--ws-auth', 'capability-token', '--ws-token-sha256', tokenHash];
}

/** exec-server 출력에서 실제로 받은 포트를 찾는다. 없으면 undefined. */
export function parseListenPort(text: string): number | undefined {
    const match = LISTEN_URL_PATTERN.exec(text);
    if (!match) {
        return undefined;
    }
    const port = Number(match[1]);
    return Number.isInteger(port) && port > 0 ? port : undefined;
}

/** exec-server 를 포트 전달할 원격 주소. vscode.env.asExternalUri 는 http(s) 주소만 전달한다. */
export function forwardTarget(port: number): string {
    return `http://127.0.0.1:${port}`;
}

/** 포트 전달 결과(http(s)://host:port/...)를 WebSocket 주소(ws(s)://host:port)로 바꾼다. 형식이 다르면 undefined. */
export function toWebSocketUrl(external: string): string | undefined {
    let url: URL;
    try {
        url = new URL(external);
    } catch {
        return undefined;
    }
    const scheme = WEBSOCKET_SCHEMES[url.protocol];
    return scheme !== undefined && url.port !== '' ? `${scheme}//${url.host}` : undefined;
}

/** 프로세스 명령행이 exec-server 인지 확인한다. pid 가 다른 프로세스에 재사용된 경우 종료하지 않기 위해 쓴다. */
export function isExecServerCommandLine(commandLine: string): boolean {
    return commandLine.includes(CODEX_EXECUTABLE) && commandLine.includes('exec-server');
}
