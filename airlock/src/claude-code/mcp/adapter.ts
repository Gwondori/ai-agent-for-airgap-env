/**
 * 프록시 MCP 의 OS/원격 I/O 어댑터. 원격 파일은 Remote 파일시스템 프로바이더(vscode-remote 스킴)로 접근한다.
 */

import * as net from 'node:net';

import { EXEC_COMMAND, failedExecResult, RIPGREP_COMMAND } from 'airlock-common/claude-code/exec';
import type { ExecRequest, ExecResult, RipgrepRequest } from 'airlock-common/claude-code/exec';
import * as vscode from 'vscode';

import { REMOTE_SCHEME } from '../../shadow/service';
import type { RemoteContext } from './model';
import { LOOPBACK_HOST, remoteUnavailableMessage } from './service';

/** Read 가 한 번에 읽는 최대 파일 크기. Edit 도 같은 제한을 쓴다. */
export const MAX_READ_BYTES = 20 * 1024 * 1024;

const PARENT_SEGMENT = '..';
/** vscode.FileSystemError.FileNotFound 의 code 값. */
const FILE_NOT_FOUND = 'FileNotFound';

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

/** 원격 파일 내용을 기록한다. 상위 디렉터리가 없으면 만든다. */
export async function writeRemote(context: RemoteContext, remotePath: string, bytes: Uint8Array): Promise<void> {
    const uri = remoteUri(context, remotePath);
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, PARENT_SEGMENT));
    await vscode.workspace.fs.writeFile(uri, bytes);
}

/** 원격 파일 정보를 조회한다. 없으면 undefined 를 반환하고, 그 외 오류는 그대로 던진다. */
export async function statRemoteIfExists(context: RemoteContext, remotePath: string): Promise<vscode.FileStat | undefined> {
    try {
        return await statRemote(context, remotePath);
    } catch (err) {
        if (err instanceof vscode.FileSystemError && err.code === FILE_NOT_FOUND) {
            return undefined;
        }
        throw err;
    }
}

/**
 * airlock-remote 확장(원격 확장 호스트)의 명령을 호출한다.
 * 확장이 설치되지 않았거나 응답이 없으면 설치 방법을 담은 실행 실패 결과를 반환한다.
 */
async function callRemote(command: string, request: ExecRequest | RipgrepRequest): Promise<ExecResult> {
    try {
        const result = await vscode.commands.executeCommand<ExecResult | undefined>(command, request);
        return result ?? failedExecResult(remoteUnavailableMessage('no result was returned'));
    } catch (err) {
        return failedExecResult(remoteUnavailableMessage(err instanceof Error ? err.message : String(err)));
    }
}

/** airlock-remote 에 셸 명령 실행을 요청한다. */
export function execRemote(request: ExecRequest): Promise<ExecResult> {
    return callRemote(EXEC_COMMAND, request);
}

/** airlock-remote 에 ripgrep 실행을 요청한다. */
export function ripgrepRemote(request: RipgrepRequest): Promise<ExecResult> {
    return callRemote(RIPGREP_COMMAND, request);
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
