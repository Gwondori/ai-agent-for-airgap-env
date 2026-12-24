/**
 * I/O for Codex conversation history migration. Finds conversation files in the local Codex home and reads their headers, and delegates the remote Codex home location and index update to remote extension commands.
 * To delete moved conversations locally, it finds and uses the local Codex CLI (app-server). Shared I/O such as locks and remote file read/write is in core/migration/adapter.
 *
 * zstd is used only if the Node bundled with VS Code supports it (Node 22.15, 23.8 or later). If unsupported, compressed conversation files are not read.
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
/** File inside the extensions install folder that lists extension folders VS Code will delete. */
const OBSOLETE_FILE = '.obsolete';
const MANIFEST_FILE = 'package.json';
const WINDOWS = 'win32';
const RELATIVE_SEPARATOR = '/';
const UTF8 = 'utf8';
/** inode value reported by file systems that do not know file identifiers. */
const UNKNOWN_INODE = 0n;
/** Maximum number of lines and characters to read when looking for the first world_state in the header. In real records it was on the 7th to 9th line, within 150KB. */
const HEADER_MAX_LINES = 500;
const HEADER_MAX_CHARS = 16 * 1024 * 1024;

/** Candidate local Codex homes. */
export function localCodexHomes(): string[] {
    return codexHomeCandidates(process.env[CODEX_HOME_ENV], os.homedir(), path);
}

/** Whether the Node of this VS Code can decompress zstd. */
export function canReadCompressed(): boolean {
    return typeof zlib.createZstdDecompress === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

/** Lists conversation files in the Codex home with relative path (`/` separated), size and modification time. Compressed files are included only if they can be decompressed. */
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

/** Converts a relative path (`/` separated) to a local absolute path. */
export function localPath(codexHome: string, relativePath: string): string {
    return path.join(codexHome, ...relativePath.split(RELATIVE_SEPARATOR));
}

/** Reads the conversation file header up to the first world_state. Compressed files are decompressed while reading, and reading stops once enough has been read. */
export async function readRolloutHeader(file: string): Promise<RolloutHeader> {
    const source = createReadStream(file);
    // pipeline passes errors of earlier streams on and closes everything. The error raised by stopping early is ignored.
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

/** Conversation name list. Empty list if none. */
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

/** Decompresses zstd. */
export function decompress(bytes: Uint8Array): Uint8Array {
    return zlib.zstdDecompressSync(bytes);
}

/** Asks the remote extension for the remote Codex home and the CLI of the official Codex extension. */
export async function remoteCodexLocation(): Promise<CodexLocation> {
    const location = await vscode.commands.executeCommand<CodexLocation | undefined>(CODEX_LOCATION_COMMAND);
    if (typeof location?.codexHome !== 'string') {
        throw new Error('the remote extension did not return the Codex location');
    }
    return location;
}

/** Puts moved conversations into the remote Codex index and receives the verified result per conversation ID. */
export async function remoteCodexIndex(threads: CodexIndexThread[]): Promise<Map<string, CodexIndexedThread>> {
    const request: CodexIndexRequest = { threads };
    const result = await vscode.commands.executeCommand<CodexIndexResult | undefined>(CODEX_INDEX_COMMAND, request);
    if (!Array.isArray(result?.threads)) {
        throw new Error('the remote extension did not return the Codex index result');
    }
    return new Map(result.threads.filter((thread) => typeof thread?.threadId === 'string').map((thread) => [thread.threadId, thread]));
}

/**
 * Local Codex CLI. Looked up in order: the CLI specified by the user (`chatgpt.cliExecutable`) → the official extension running in this window's local extension host → the official extension in the extensions install folder.
 * In a remote window the official extension runs on the remote host, so it is looked up in the extensions install folder. The old Airlock wrapper is not used. undefined if nothing is executable.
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

/** The highest version, among the official Codex extensions in the extensions install folder, that VS Code will keep. */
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

/** Extension ID (lowercase) and version from the extension folder's package.json. undefined if unreadable. */
async function readManifest(extensionPath: string): Promise<{ id: string; version: string } | undefined> {
    try {
        const manifest = JSON.parse((await readTextFile(path.join(extensionPath, MANIFEST_FILE))) ?? '') as { publisher?: unknown; name?: unknown; version?: unknown };
        if (typeof manifest.publisher === 'string' && typeof manifest.name === 'string' && typeof manifest.version === 'string') {
            return { id: `${manifest.publisher}.${manifest.name}`.toLowerCase(), version: manifest.version };
        }
    } catch {
        // Skip unreadable folders.
    }
    return undefined;
}

/**
 * Whether the conversation path Codex reported is this file. Compared by file identifier (device, inode), not by path string.
 * This is because Codex reports the path with symbolic links resolved, and the name without compression for compressed conversations (confirmed with CLI 0.179). If the identifier is unknown, it is treated as a different file.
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

/** Device number and inode of a file. undefined if missing or the inode is unknown. */
async function fileIdentity(file: string): Promise<{ dev: bigint; ino: bigint } | undefined> {
    try {
        const info = await stat(file, { bigint: true });
        return info.ino === UNKNOWN_INODE ? undefined : { dev: info.dev, ino: info.ino };
    } catch {
        return undefined;
    }
}

/** Runs the local Codex CLI as an app-server with this Codex home. clientVersion is the version of this extension reported to the app-server. */
export function connectLocalCodex(cliPath: string, codexHome: string, clientVersion: string): Promise<AppServerClient> {
    return AppServerClient.connect(cliPath, { [CODEX_HOME_ENV]: codexHome, [RUST_LOG_ENV]: RUST_LOG_LEVEL }, os.homedir(), clientVersion);
}
