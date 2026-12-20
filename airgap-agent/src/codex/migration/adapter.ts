/**
 * Codex 대화 기록 이전 입출력. 로컬 Codex 홈의 대화 파일을 찾아 머리말을 읽고, 원격 Codex 홈 위치와 색인 갱신은 원격 확장 명령으로 맡긴다.
 * 잠금, 원격 파일 쓰기·읽기 같은 공용 입출력은 core/migration/adapter 에 있다.
 *
 * zstd 는 VS Code 에 들어 있는 Node 가 지원할 때만 쓴다(Node 22.15·23.8 이상). 지원하지 않으면 압축된 대화 파일은 읽지 않는다.
 */

import { createReadStream } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream';
import * as zlib from 'node:zlib';

import { CODEX_INDEX_COMMAND, CODEX_LOCATION_COMMAND } from 'airgap-agent-common/codex';
import type { CodexIndexedThread, CodexIndexRequest, CodexIndexResult, CodexIndexThread, CodexLocation } from 'airgap-agent-common/codex';
import * as vscode from 'vscode';

import { statFile } from '../../core/migration/adapter';
import type { MigrationFile } from '../../core/migration/model';
import type { RolloutHeader } from './model';
import { isCompressed, isRolloutFileName, localCodexHomes as codexHomeCandidates, parseThreadNames, scanHeaderLine, SESSION_DIRS, SESSION_INDEX_FILE } from './service';

const CODEX_HOME_ENV = 'CODEX_HOME';
const RELATIVE_SEPARATOR = '/';
const UTF8 = 'utf8';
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
