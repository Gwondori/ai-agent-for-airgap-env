/**
 * 프록시 MCP 의 OS/원격 I/O 어댑터. 원격 파일은 Remote 파일시스템 프로바이더(vscode-remote 스킴)로 접근한다.
 */

import * as net from 'node:net';

import { EXEC_COMMAND, failedExecResult } from 'airlock-common/exec';
import type { ExecRequest, ExecResult } from 'airlock-common/exec';
import * as vscode from 'vscode';

import { REMOTE_SCHEME } from '../shadow/service';
import type { RemoteContext } from './model';
import { LOOPBACK_HOST } from './service';

/** Read 가 한 번에 읽는 최대 파일 크기. */
export const MAX_READ_BYTES = 20 * 1024 * 1024;

/** 원격 POSIX 경로를 vscode-remote URI 로 변환한다. */
export function remoteUri(context: RemoteContext, remotePath: string): vscode.Uri {
    return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority: context.remoteAuthority, path: remotePath });
}

/** 원격 파일의 종류와 크기를 조회한다. */
export async function statRemote(context: RemoteContext, remotePath: string): Promise<vscode.FileStat> {
    return vscode.workspace.fs.stat(remoteUri(context, remotePath));
}

/** 원격 파일 내용을 읽는다. */
export async function readRemote(context: RemoteContext, remotePath: string): Promise<Uint8Array> {
    return vscode.workspace.fs.readFile(remoteUri(context, remotePath));
}

/**
 * airlock-remote 확장(원격 확장 호스트)에 명령 실행을 요청한다.
 * 확장이 설치되지 않았거나 응답이 없으면 실행 실패 결과를 반환한다.
 */
export async function execRemote(request: ExecRequest): Promise<ExecResult> {
    try {
        const result = await vscode.commands.executeCommand<ExecResult | undefined>(EXEC_COMMAND, request);
        return result ?? failedExecResult('airlock-remote returned no result');
    } catch (err) {
        return failedExecResult(`airlock-remote is not available on the remote host (${err instanceof Error ? err.message : String(err)})`);
    }
}

/** 루프백 주소에서 OS 가 배정한 빈 포트 번호를 얻는다. */
export function findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, LOOPBACK_HOST, () => {
            const address = probe.address();
            probe.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port assigned'))));
        });
    });
}
