/**
 * Codex 대화 기록 이전 입출력. 로컬 Codex 홈의 대화 파일을 찾아 머리말을 읽고, 원격 Codex 홈 위치와 색인 갱신은 원격 확장 명령으로 맡긴다.
 * 옮긴 대화를 PC 에서 지울 때는 로컬 Codex CLI(app-server)를 찾아 쓴다. 잠금, 원격 파일 쓰기·읽기 같은 공용 입출력은 core/migration/adapter 에 있다.
 *
 * zstd 는 VS Code 에 들어 있는 Node 가 지원할 때만 쓴다(Node 22.15·23.8 이상). 지원하지 않으면 압축된 대화 파일은 읽지 않는다.
 */

import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';

import { CODEX_INDEX_COMMAND, CODEX_LOCATION_COMMAND } from 'airgap-agent-common/codex';
import type { CodexIndexedThread, CodexIndexRequest, CodexIndexResult, CodexIndexThread, CodexLocation } from 'airgap-agent-common/codex';
import { AppServerClient, isRunnable } from 'airgap-agent-common/codex-app-server';
import { CLI_EXECUTABLE_KEY, cliRelativePath, CODEX_CONFIG_SECTION, CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';
import * as vscode from 'vscode';

import { readTextFile } from '../../core/files';
import { statFile } from '../../core/migration/adapter';
import type { MigrationFile } from '../../core/migration/model';
import { isLegacyWrapper, LEGACY_CODEX_WRAPPER_STEM } from '../../legacy/service';
import type { InstalledCodexExtension, RolloutHeader } from './model';
import { isCodexExtensionDirName, isCompressed, isRolloutFileName, localCodexHomes as codexHomeCandidates, parseObsolete, parseThreadNames, pickCodexExtension, rolloutVariants, scanHeaderLine, SESSION_DIRS, SESSION_INDEX_FILE } from './service';

const CODEX_HOME_ENV = 'CODEX_HOME';
const RUST_LOG_ENV = 'RUST_LOG';
const RUST_LOG_LEVEL = 'warn';
/** VS Code 가 지울 예정인 확장 폴더를 적어 두는 확장 설치 폴더 안의 파일. */
const OBSOLETE_FILE = '.obsolete';
const MANIFEST_FILE = 'package.json';
const WINDOWS = 'win32';
const RELATIVE_SEPARATOR = '/';
const UTF8 = 'utf8';
/** 파일 식별자를 모르는 파일 시스템이 주는 inode 값. */
const UNKNOWN_INODE = 0n;
/** 머리말에서 첫 world_state 를 찾을 때 읽을 최대 줄 수와 글자 수. 실제 기록은 7~9번째 줄, 150KB 안에 있었다. */
const HEADER_MAX_LINES = 500;
const HEADER_MAX_CHARS = 16 * 1024 * 1024;

/** 로컬 Codex 홈 후보. */
export function localCodexHomes(): string[] {
    return codexHomeCandidates(process.env[CODEX_HOME_ENV], os.homedir(), path);
}

/** 이 VS Code 의 Node 가 zstd 를 풀 수 있는지. */
export function canReadCompressed(): boolean {
    return typeof zlib.createZstdDecompress === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/** Codex 홈의 대화 파일을 상대경로(`/` 구분)와 크기·수정 시각으로 나열한다. 압축 파일은 풀 수 있을 때만 넣는다. */
export async function listRollouts(codexHome: string): Promise<MigrationFile[]> {
    const compressed = canReadCompressed();
    const files: MigrationFile[] = [];
    for (const dir of SESSION_DIRS) {
        for (const relativePath of await listFiles(path.join(codexHome, dir), dir)) {
            const name = relativePath.slice(relativePath.lastIndexOf(RELATIVE_SEPARATOR) + 1);
            if (!isRolloutFileName(name) || (isCompressed(name) && !compressed)) {
                continue;
            }
            const info = await statFile(localPath(codexHome, relativePath));
            if (info) {
                files.push({ relativePath, ...info });
            }
        }
    }
    return files;
}

async function listFiles(dir: string, prefix: string): Promise<string[]> {
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    const files: string[] = [];
    for (const entry of entries) {
        const relativePath = `${prefix}${RELATIVE_SEPARATOR}${entry.name}`;
        if (entry.isDirectory()) {
            files.push(...(await listFiles(path.join(dir, entry.name), relativePath)));
        } else if (entry.isFile()) {
            files.push(relativePath);
        }
    }
    return files;
}

/** 상대경로(`/` 구분)를 로컬 절대경로로 바꾼다. */
export function localPath(codexHome: string, relativePath: string): string {
    return path.join(codexHome, ...relativePath.split(RELATIVE_SEPARATOR));
}

/** 대화 파일 머리말을 첫 world_state 까지 읽는다. 압축 파일은 풀면서 읽고, 필요한 만큼 읽으면 멈춘다. */
export async function readRolloutHeader(file: string): Promise<RolloutHeader> {
    const source = createReadStream(file);
    // pipeline 은 앞 스트림의 오류를 뒤로 넘기고 모두 닫는다. 일찍 멈출 때 나는 오류는 무시한다.
    const input = isCompressed(file) ? pipeline(source, zlib.createZstdDecompress(), () => undefined) : source;
    const lines = createInterface({ input, crlfDelay: Infinity });
    let header: RolloutHeader = { threadId: undefined, shadowKey: undefined, done: false };
    let count = 0;
    let chars = 0;
    try {
        for await (const line of lines) {
            header = scanHeaderLine(line, header);
            count += 1;
            chars += line.length;
            if (header.done || count >= HEADER_MAX_LINES || chars >= HEADER_MAX_CHARS) {
                break;
            }
        }
    } finally {
        lines.close();
        input.destroy();
        source.destroy();
    }
    return { ...header, done: true };
}

/** 대화 이름 목록. 없으면 빈 목록. */
export async function readThreadNames(codexHome: string): Promise<Map<string, string>> {
    try {
        return parseThreadNames(await readFile(path.join(codexHome, SESSION_INDEX_FILE), UTF8));
    } catch {
        return new Map();
    }
}

export async function readLocalFile(file: string): Promise<Uint8Array> {
    return readFile(file);
}

/** zstd 압축을 푼다. */
export function decompress(bytes: Uint8Array): Uint8Array {
    return zlib.zstdDecompressSync(bytes);
}

/** 원격 Codex 홈과 공식 Codex 확장의 CLI 를 원격 확장에 묻는다. */
export async function remoteCodexLocation(): Promise<CodexLocation> {
    const location = await vscode.commands.executeCommand<CodexLocation | undefined>(CODEX_LOCATION_COMMAND);
    if (typeof location?.codexHome !== 'string') {
        throw new Error('the remote extension did not return the Codex location');
    }
    return location;
}

/** 옮긴 대화를 원격 Codex 색인에 넣고 확인한 결과를 대화 ID 별로 받는다. */
export async function remoteCodexIndex(threads: CodexIndexThread[]): Promise<Map<string, CodexIndexedThread>> {
    const request: CodexIndexRequest = { threads };
    const result = await vscode.commands.executeCommand<CodexIndexResult | undefined>(CODEX_INDEX_COMMAND, request);
    if (!Array.isArray(result?.threads)) {
        throw new Error('the remote extension did not return the Codex index result');
    }
    return new Map(result.threads.filter((thread) => typeof thread?.threadId === 'string').map((thread) => [thread.threadId, thread]));
}

/**
 * 로컬 Codex CLI. 사용자가 지정한 CLI(`chatgpt.cliExecutable`) → 이 창의 로컬 확장 호스트에서 실행 중인 공식 확장 → 확장 설치 폴더의 공식 확장 순으로 찾는다.
 * 원격 창에서는 공식 확장이 원격에서 실행되므로 확장 설치 폴더에서 찾는다. 옛 Airlock wrapper 는 쓰지 않는다. 실행할 수 있는 것이 없으면 undefined.
 */
export async function findLocalCli(extensionsDir: string): Promise<string | undefined> {
    const candidates: string[] = [];
    const configured = vscode.workspace.getConfiguration(CODEX_CONFIG_SECTION).get<unknown>(CLI_EXECUTABLE_KEY);
    if (typeof configured === 'string' && configured.trim() !== '' && !isLegacyWrapper(configured, LEGACY_CODEX_WRAPPER_STEM, process.platform === WINDOWS)) {
        candidates.push(configured.trim());
    }
    const relative = cliRelativePath(process.platform, process.arch);
    if (relative) {
        const running = vscode.extensions.getExtension(CODEX_EXTENSION_ID);
        if (running) {
            candidates.push(path.join(running.extensionPath, relative));
        }
        const installed = await installedCodexExtension(extensionsDir);
        if (installed) {
            candidates.push(path.join(installed.extensionPath, relative));
        }
    }
    for (const candidate of candidates) {
        if (await isRunnable(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

/** 확장 설치 폴더에 있는 공식 Codex 확장 중 VS Code 가 남겨 둘 가장 높은 버전. */
async function installedCodexExtension(extensionsDir: string): Promise<InstalledCodexExtension | undefined> {
    let names: string[];
    try {
        names = await readdir(extensionsDir);
    } catch {
        return undefined;
    }
    const found: InstalledCodexExtension[] = [];
    for (const dirName of names.filter(isCodexExtensionDirName)) {
        const extensionPath = path.join(extensionsDir, dirName);
        const manifest = await readManifest(extensionPath);
        if (manifest && manifest.id === CODEX_EXTENSION_ID) {
            found.push({ dirName, extensionPath, version: manifest.version });
        }
    }
    return pickCodexExtension(found, parseObsolete(await readTextFile(path.join(extensionsDir, OBSOLETE_FILE))));
}

/** 확장 폴더 package.json 의 확장 ID(소문자)와 버전. 읽지 못하면 undefined. */
async function readManifest(extensionPath: string): Promise<{ id: string; version: string } | undefined> {
    try {
        const manifest = JSON.parse((await readTextFile(path.join(extensionPath, MANIFEST_FILE))) ?? '') as { publisher?: unknown; name?: unknown; version?: unknown };
        if (typeof manifest.publisher === 'string' && typeof manifest.name === 'string' && typeof manifest.version === 'string') {
            return { id: `${manifest.publisher}.${manifest.name}`.toLowerCase(), version: manifest.version };
        }
    } catch {
        // 읽을 수 없는 폴더는 건너뛴다.
    }
    return undefined;
}

/**
 * Codex 가 알려 준 대화 경로가 이 파일인지. 경로 문자열이 아니라 파일 식별자(장치, inode)로 비교한다.
 * Codex 는 심볼릭 링크를 푼 경로를, 압축한 대화는 압축하지 않은 이름으로 알려 주기 때문이다(CLI 0.179 확인). 식별자를 모르면 다른 파일로 본다.
 */
export async function isSameLocalFile(reported: string, file: string): Promise<boolean> {
    const target = await fileIdentity(file);
    if (!target) {
        return false;
    }
    for (const candidate of rolloutVariants(reported)) {
        const identity = await fileIdentity(candidate);
        if (identity && identity.dev === target.dev && identity.ino === target.ino) {
            return true;
        }
    }
    return false;
}

/** 파일의 장치 번호와 inode. 없거나 inode 를 모르면 undefined. */
async function fileIdentity(file: string): Promise<{ dev: bigint; ino: bigint } | undefined> {
    try {
        const info = await stat(file, { bigint: true });
        return info.ino === UNKNOWN_INODE ? undefined : { dev: info.dev, ino: info.ino };
    } catch {
        return undefined;
    }
}

/** 로컬 Codex CLI 를 이 Codex 홈으로 app-server 로 실행한다. clientVersion 은 app-server 에 알릴 이 확장의 버전이다. */
export function connectLocalCodex(cliPath: string, codexHome: string, clientVersion: string): Promise<AppServerClient> {
    return AppServerClient.connect(cliPath, { [CODEX_HOME_ENV]: codexHome, [RUST_LOG_ENV]: RUST_LOG_LEVEL }, os.homedir(), clientVersion);
}
