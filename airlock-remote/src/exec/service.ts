/**
 * 원격 명령 실행 로직. 순수 함수와 상태가 단순한 버퍼로만 구성하여 프로세스 없이 테스트한다.
 */

import { EXEC_PROTOCOL_VERSION } from 'airlock-common/exec';
import type { ExecRequest } from 'airlock-common/exec';

const FALLBACK_SHELL = '/bin/sh';
const SHELL_COMMAND_FLAG = '-c';
const POSIX_ROOT = '/';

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

/** 다른 확장 호스트에서 받은 요청을 검증한다. 문제가 있으면 오류 메시지를 반환한다. */
export function validateRequest(raw: unknown): ExecRequest | string {
    if (typeof raw !== 'object' || raw === null) {
        return 'request must be an object';
    }
    const request = raw as Partial<ExecRequest>;
    if (request.version !== EXEC_PROTOCOL_VERSION) {
        return `unsupported protocol version ${String(request.version)} (expected ${EXEC_PROTOCOL_VERSION})`;
    }
    if (typeof request.command !== 'string' || request.command.trim() === '') {
        return 'command is empty';
    }
    if (typeof request.cwd !== 'string' || !request.cwd.startsWith(POSIX_ROOT)) {
        return 'cwd must be an absolute POSIX path';
    }
    if (!isPositiveInteger(request.timeoutMs) || !isPositiveInteger(request.maxOutputBytes)) {
        return 'timeoutMs and maxOutputBytes must be positive integers';
    }
    return request as ExecRequest;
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
