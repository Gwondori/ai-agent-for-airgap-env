/**
 * 원격 명령 실행 로직. 순수 함수와 상태가 단순한 버퍼로만 구성하여 프로세스 없이 테스트한다.
 */

import { posix, win32 } from 'node:path';

import { EXEC_PROTOCOL_VERSION } from 'airlock-common/claude-code/exec';
import type { ExecRequest, RipgrepRequest } from 'airlock-common/claude-code/exec';

const FALLBACK_SHELL = '/bin/sh';
const SHELL_COMMAND_FLAG = '-c';
const POSIX_ROOT = '/';
const WINDOWS_PLATFORM = 'win32';
const RIPGREP_NAME = 'rg';
const RIPGREP_WINDOWS_NAME = 'rg.exe';
/** VS Code(서버) 설치 루트 아래 모듈 디렉터리. 패키지 형식에 따라 asar 해제 경로일 수 있다. */
const MODULE_DIRS: readonly string[] = ['node_modules', 'node_modules.asar.unpacked'];
/** 플랫폼별 하위 디렉터리를 두는 ripgrep 패키지 (VS Code 1.14x 서버에서 확인). bin/<platform>-<arch>/rg 형태다. */
const RIPGREP_UNIVERSAL_DIR: readonly string[] = ['@vscode', 'ripgrep-universal', 'bin'];
/** 이전 VS Code 의 ripgrep 패키지. bin/rg 형태다. */
const RIPGREP_LEGACY_DIR: readonly string[] = ['@vscode', 'ripgrep', 'bin'];

/** 셸 실행 파일과 인자. */
export interface ShellInvocation {
    file: string;
    args: string[];
}

/** 명령을 실행할 셸과 인자를 정한다. 사용자의 기본 셸($SHELL)을 쓰고, 없으면 /bin/sh 를 쓴다. */
export function shellInvocation(command: string, envShell: string | undefined): ShellInvocation {
    const shell = envShell !== undefined && envShell.trim() !== '' ? envShell : FALLBACK_SHELL;
    return { file: shell, args: [SHELL_COMMAND_FLAG, command] };
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** 두 요청 형식에 공통인 버전, 작업 디렉터리, 제한 값을 검증한다. 문제가 있으면 오류 메시지를 반환한다. */
function validateCommon(raw: unknown): string | undefined {
    if (typeof raw !== 'object' || raw === null) {
        return 'request must be an object';
    }
    const request = raw as Partial<ExecRequest>;
    if (request.version !== EXEC_PROTOCOL_VERSION) {
        return `unsupported protocol version ${String(request.version)} (expected ${EXEC_PROTOCOL_VERSION})`;
    }
    if (typeof request.cwd !== 'string' || !request.cwd.startsWith(POSIX_ROOT)) {
        return 'cwd must be an absolute POSIX path';
    }
    if (!isPositiveInteger(request.timeoutMs) || !isPositiveInteger(request.maxOutputBytes)) {
        return 'timeoutMs and maxOutputBytes must be positive integers';
    }
    return undefined;
}

/** 다른 확장 호스트에서 받은 셸 명령 요청을 검증한다. 문제가 있으면 오류 메시지를 반환한다. */
export function validateRequest(raw: unknown): ExecRequest | string {
    const error = validateCommon(raw);
    if (error !== undefined) {
        return error;
    }
    const request = raw as Partial<ExecRequest>;
    if (typeof request.command !== 'string' || request.command.trim() === '') {
        return 'command is empty';
    }
    return request as ExecRequest;
}

/** 다른 확장 호스트에서 받은 ripgrep 요청을 검증한다. 문제가 있으면 오류 메시지를 반환한다. */
export function validateRipgrepRequest(raw: unknown): RipgrepRequest | string {
    const error = validateCommon(raw);
    if (error !== undefined) {
        return error;
    }
    const request = raw as Partial<RipgrepRequest>;
    if (!Array.isArray(request.args) || request.args.length === 0 || !request.args.every((arg) => typeof arg === 'string')) {
        return 'args must be a non-empty array of strings';
    }
    return request as RipgrepRequest;
}

/** VS Code(서버) 설치 루트에서 ripgrep 실행 파일 후보 경로를 우선순위 순으로 반환한다. */
export function ripgrepCandidates(appRoot: string, platform: string, arch: string): string[] {
    const windows = platform === WINDOWS_PLATFORM;
    const name = windows ? RIPGREP_WINDOWS_NAME : RIPGREP_NAME;
    const pathApi = windows ? win32 : posix;
    return MODULE_DIRS.flatMap((modules) => [
        pathApi.join(appRoot, modules, ...RIPGREP_UNIVERSAL_DIR, `${platform}-${arch}`, name),
        pathApi.join(appRoot, modules, ...RIPGREP_LEGACY_DIR, name),
    ]);
}

/** 바이트 수 제한이 있는 출력 버퍼. 제한을 넘는 부분은 버리고 잘림 여부를 기록한다. */
export class OutputBuffer {
    private readonly chunks: Buffer[] = [];
    private size = 0;
    private overflowed = false;

    constructor(private readonly limit: number) {}

    append(chunk: Buffer): void {
        const room = this.limit - this.size;
        if (chunk.length > room) {
            this.overflowed = true;
        }
        if (room <= 0) {
            return;
        }
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        this.chunks.push(part);
        this.size += part.length;
    }

    get truncated(): boolean {
        return this.overflowed;
    }

    text(): string {
        return Buffer.concat(this.chunks).toString('utf8');
    }
}
