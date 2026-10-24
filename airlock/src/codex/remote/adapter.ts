/**
 * 원격 Codex 준비 어댑터. VSIX 다운로드, 번들 압축, 원격 업로드, airlock-remote 명령 호출을 담당한다.
 *
 * 다운로드는 확장 호스트의 https 를 쓴다. VS Code 는 확장 호스트의 http/https 에 http.proxy 설정을 적용한다.
 * VSIX 는 수백 MB 이므로 메모리에 올리지 않고 스트림으로 처리한다.
 */

import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import * as https from 'node:https';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip, createInflate } from 'node:zlib';

import { CODEX_INSTALL_COMMAND, CODEX_START_COMMAND, CODEX_STATUS_COMMAND } from 'airlock-common/codex';
import type { CodexEndpoint, CodexInstallResult, CodexRequest, CodexStatus, CodexTarget } from 'airlock-common/codex';
import * as tar from 'tar-stream';
import * as vscode from 'vscode';
import * as yauzl from 'yauzl';

import { archiveEntryName, entryMode } from './service';

const MAX_REDIRECTS = 5;
const HTTP_OK = 200;
const REDIRECT_STATUS_MIN = 300;
const REDIRECT_STATUS_MAX = 399;
const TEMP_SUFFIX = '.part';
const CONTENT_ENCODING_HEADER = 'content-encoding';
const CONTENT_LENGTH_HEADER = 'content-length';
const REMOTE_SCHEME = 'vscode-remote';
const POSIX_SEPARATOR = '/';

/** 응답 본문을 압축 방식에 맞게 푼다. Marketplace 는 요청에 따라 gzip 으로 보낼 수 있다. */
function decodedBody(response: IncomingMessage): Readable {
    const encoding = response.headers[CONTENT_ENCODING_HEADER];
    if (encoding === 'gzip') {
        return response.pipe(createGunzip());
    }
    if (encoding === 'deflate') {
        return response.pipe(createInflate());
    }
    return response;
}

/** 리다이렉트를 따라가 응답을 받는다. 200 이 아니면 예외를 던진다. */
function request(url: string, redirects: number): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
        https.get(url, (response) => {
            const status = response.statusCode ?? 0;
            const location = response.headers.location;
            if (status >= REDIRECT_STATUS_MIN && status <= REDIRECT_STATUS_MAX && location !== undefined) {
                response.resume();
                if (redirects >= MAX_REDIRECTS) {
                    reject(new Error(`too many redirects for ${url}`));
                    return;
                }
                request(new URL(location, url).toString(), redirects + 1).then(resolve, reject);
                return;
            }
            if (status !== HTTP_OK) {
                response.resume();
                reject(new Error(`download failed with HTTP ${status}: ${url}`));
                return;
            }
            resolve(response);
        }).on('error', reject);
    });
}

/**
 * 주소의 내용을 파일로 내려받는다. 같은 위치의 임시 파일에 받은 뒤 이름을 바꾸므로 중간에 실패하면 파일이 남지 않는다.
 * onProgress 에는 받은 바이트 수와 전체 크기(알 수 없으면 undefined)를 넘긴다.
 */
export async function download(url: string, file: string, onProgress: (received: number, total: number | undefined) => void): Promise<void> {
    const response = await request(url, 0);
    const length = Number(response.headers[CONTENT_LENGTH_HEADER]);
    const total = Number.isFinite(length) && length > 0 ? length : undefined;
    let received = 0;
    response.on('data', (chunk: Buffer) => {
        received += chunk.length;
        onProgress(received, total);
    });
    const temp = `${file}${TEMP_SUFFIX}`;
    try {
        await pipeline(decodedBody(response), createWriteStream(temp));
        await rename(temp, file);
    } catch (err) {
        await rm(temp, { force: true });
        throw err;
    }
}

function openZip(file: string): Promise<yauzl.ZipFile> {
    return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => (err ? reject(err) : resolve(zip as yauzl.ZipFile))));
}

function openEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
    return new Promise((resolve, reject) => zip.openReadStream(entry, (err, stream) => (err ? reject(err) : resolve(stream as Readable))));
}

/**
 * VSIX 안의 원격 플랫폼 번들(extension/bin/<binDir>/)만 tar.gz 로 묶는다. 묶은 파일 수를 반환한다.
 * zip 의 유닉스 권한을 그대로 옮겨 실행 파일 권한을 유지한다. 임시 파일에 쓴 뒤 이름을 바꾼다.
 */
export async function packBundle(vsix: string, archive: string, target: CodexTarget): Promise<number> {
    const zip = await openZip(vsix);
    const pack = tar.pack();
    const temp = `${archive}${TEMP_SUFFIX}`;
    const written = pipeline(pack, createGzip(), createWriteStream(temp));
    let count = 0;
    try {
        await new Promise<void>((resolve, reject) => {
            zip.on('error', reject);
            zip.on('end', resolve);
            zip.on('entry', (entry: yauzl.Entry) => {
                const name = archiveEntryName(entry.fileName, target);
                if (name === undefined) {
                    zip.readEntry();
                    return;
                }
                openEntry(zip, entry)
                    .then((source) => new Promise<void>((done, fail) => {
                        const sink = pack.entry({ name, size: entry.uncompressedSize, mode: entryMode(entry.externalFileAttributes), mtime: entry.getLastModDate() }, (err) => (err ? fail(err) : done()));
                        source.on('error', fail);
                        source.pipe(sink);
                    }))
                    .then(() => {
                        count++;
                        zip.readEntry();
                    }, reject);
            });
            zip.readEntry();
        });
        pack.finalize();
        await written;
        await rename(temp, archive);
    } catch (err) {
        pack.destroy();
        await written.catch(() => undefined);
        await rm(temp, { force: true });
        throw err;
    }
    if (count === 0) {
        throw new Error(`${vsix} does not contain extension/bin/${target.binDir}`);
    }
    return count;
}

/** 원격 경로(POSIX)의 vscode-remote URI. */
export function remoteUri(authority: string, path: string): vscode.Uri {
    return vscode.Uri.from({ scheme: REMOTE_SCHEME, authority, path });
}

/** 로컬 파일을 VS Code 원격 파일시스템으로 원격 경로에 올린다. 상위 디렉터리를 먼저 만든다. */
export async function uploadFile(local: string, authority: string, remotePath: string): Promise<void> {
    const parent = remotePath.slice(0, remotePath.lastIndexOf(POSIX_SEPARATOR));
    await vscode.workspace.fs.createDirectory(remoteUri(authority, parent));
    await vscode.workspace.fs.writeFile(remoteUri(authority, remotePath), await readFile(local));
}

/** 파일이 있는지 확인한다. */
export async function fileExists(file: string): Promise<boolean> {
    try {
        return (await stat(file)).isFile();
    } catch {
        return false;
    }
}

/** 캐시 루트에서 지금 확장 버전이 아닌 디렉터리를 지운다. 확장이 업데이트되면 이전 버전 캐시가 쌓이지 않게 한다. */
export async function removeOtherCacheVersions(root: string, keepVersion: string): Promise<void> {
    let names: string[];
    try {
        names = await readdir(root);
    } catch {
        return;
    }
    await Promise.all(names.filter((name) => name !== keepVersion).map((name) => rm(join(root, name), { recursive: true, force: true })));
}

/** 캐시 디렉터리를 만든다. */
export async function ensureDirectory(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true });
}

/** 파일을 지운다. 없으면 무시한다. */
export async function removeFile(file: string): Promise<void> {
    await rm(file, { force: true });
}

/** airlock-remote 에 원격 Codex 상태를 묻는다. 명령이 없으면(이전 버전) undefined. */
export async function remoteStatus(codexRequest: CodexRequest): Promise<CodexStatus | undefined> {
    try {
        return await vscode.commands.executeCommand<CodexStatus>(CODEX_STATUS_COMMAND, codexRequest);
    } catch {
        return undefined;
    }
}

/** airlock-remote 에 올린 압축 파일 설치를 요청한다. */
export async function remoteInstall(codexRequest: CodexRequest): Promise<CodexInstallResult> {
    return vscode.commands.executeCommand<CodexInstallResult>(CODEX_INSTALL_COMMAND, codexRequest);
}

/** airlock-remote 에 exec-server 시작을 요청한다. */
export async function remoteStart(codexRequest: CodexRequest): Promise<CodexEndpoint> {
    return vscode.commands.executeCommand<CodexEndpoint>(CODEX_START_COMMAND, codexRequest);
}
