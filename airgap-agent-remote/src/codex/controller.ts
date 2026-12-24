/**
 * Remote Codex command boundary. Handles the local extension's requests to move Codex conversation history.
 *
 * Index refresh order: set the original modification time on the moved files -> run the official extension's CLI as app-server -> read each conversation with `thread/read` so it enters the index
 * (`thread/name/set` if it has a name) -> look it up in the index again with `thread/list`. Only conversations found in the index are reported as confirmed.
 * `thread/read` finds conversation files that are not in the index under `sessions/` and `archived_sessions/` and adds them to the index without changing the file (verified with CLI 0.179).
 */

import { realpathSync } from 'node:fs';
import { utimes } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CodexIndexedThread, CodexIndexResult, CodexIndexThread, CodexLocation } from 'airgap-agent-common/codex';
import { AppServerClient, isRunnable } from 'airgap-agent-common/codex-app-server';
import { CLI_EXECUTABLE_KEY, cliRelativePath, CODEX_CONFIG_SECTION, CODEX_EXTENSION_ID } from 'airgap-agent-common/codex-cli';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { probeShellHome } from './adapter';
import { chunk, CODEX_HOME_ENV, isSameRollout, parseIndexRequest, resolveCodexHome, rolloutPath, shouldProbeShell } from './service';

const SHELL_ENV = 'SHELL';
const RUST_LOG_ENV = 'RUST_LOG';
const RUST_LOG_LEVEL = 'warn';
/** Maximum number of `includedThreadIds` for `thread/list`. */
const LIST_PAGE_SIZE = 100;
/** Conversation kinds not to exclude from the index check. If omitted only interactive ones are found, so all kinds are listed (app-server v2 ThreadSourceKind). */
const ALL_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

/** Codex home for the official Codex extension on the remote host. */
async function resolveHome(): Promise<string> {
    const env = process.env[CODEX_HOME_ENV] || undefined;
    const shell = process.env[SHELL_ENV];
    const probe = shell && shouldProbeShell(env, vscode.env.remoteName, shell) ? await probeShellHome(shell) : undefined;
    return resolveCodexHome(env, probe, os.homedir(), (value) => realpathSync.native(value));
}

/** The official Codex extension on the remote host and the CLI it runs. If the user did not set a CLI, it is the CLI bundled in the extension. */
async function findCli(): Promise<Omit<CodexLocation, 'codexHome'>> {
    const extension = vscode.extensions.getExtension(CODEX_EXTENSION_ID);
    if (!extension) {
        return {};
    }
    const version = typeof extension.packageJSON?.version === 'string' ? extension.packageJSON.version : undefined;
    const configured = vscode.workspace.getConfiguration(CODEX_CONFIG_SECTION).get<unknown>(CLI_EXECUTABLE_KEY);
    const relative = cliRelativePath(process.platform, process.arch);
    const candidates = [typeof configured === 'string' ? configured.trim() : '', relative ? path.join(extension.extensionPath, relative) : ''].filter((value) => value.length > 0);
    for (const candidate of candidates) {
        if (await isRunnable(candidate)) {
            return { cliPath: candidate, ...(version ? { extensionVersion: version } : {}) };
        }
    }
    logger().warn(`no runnable Codex CLI in ${candidates.join(', ') || '<none>'}`);
    return version ? { extensionVersion: version } : {};
}

/** Reports the remote Codex home and the official extension's CLI. */
export async function codexLocation(): Promise<CodexLocation> {
    const location: CodexLocation = { codexHome: await resolveHome(), ...(await findCli()) };
    logger().info(`codex location home=${location.codexHome} cli=${location.cliPath ?? '<none>'} extension=${location.extensionVersion ?? '<none>'}`);
    return location;
}

/** Puts the moved conversations into the remote Codex index and checks them. `clientVersion` is this extension's version reported to app-server. */
export async function codexIndex(raw: unknown, clientVersion: string): Promise<CodexIndexResult> {
    const log = logger();
    const request = parseIndexRequest(raw);
    if (!request) {
        throw new Error('invalid codex index request');
    }
    const codexHome = await resolveHome();
    const { cliPath } = await findCli();
    if (!cliPath) {
        throw new Error('The Codex extension is not installed on the remote host.');
    }
    const results = new Map<string, CodexIndexedThread>();
    const ready: CodexIndexThread[] = [];
    for (const thread of request.threads) {
        const time = new Date(thread.mtimeMs);
        try {
            await utimes(rolloutPath(codexHome, thread.relativePath), time, time);
            ready.push(thread);
        } catch (err) {
            results.set(thread.threadId, { threadId: thread.threadId, indexed: false, error: `could not set the modified time: ${err}` });
        }
    }
    const client = await AppServerClient.connect(cliPath, { [CODEX_HOME_ENV]: codexHome, [RUST_LOG_ENV]: RUST_LOG_LEVEL }, os.homedir(), clientVersion);
    try {
        const read = await readThreads(client, ready, results);
        const listed = await listIndexed(client, read.map((thread) => thread.threadId));
        for (const thread of read) {
            const indexed = listed === undefined || listed.has(thread.threadId);
            results.set(thread.threadId, indexed ? { threadId: thread.threadId, indexed } : { threadId: thread.threadId, indexed, error: 'not found in the Codex index' });
        }
    } finally {
        await client.close();
    }
    const threads = request.threads.map((thread) => results.get(thread.threadId) ?? { threadId: thread.threadId, indexed: false, error: 'not processed' });
    log.info(`codex index home=${codexHome}: ${threads.filter((thread) => thread.indexed).length}/${threads.length} indexed`);
    for (const thread of threads.filter((item) => !item.indexed)) {
        log.warn(`codex thread ${thread.threadId} not indexed: ${thread.error}`);
    }
    return { threads };
}

/**
 * Reads each conversation with `thread/read` so it enters the index, and moves the name. If Codex read a different file (a conversation with the same ID already exists), it is a failure.
 * Returns the conversations that were read.
 */
async function readThreads(client: AppServerClient, threads: CodexIndexThread[], results: Map<string, CodexIndexedThread>): Promise<CodexIndexThread[]> {
    const read: CodexIndexThread[] = [];
    for (const thread of threads) {
        try {
            const result = (await client.request('thread/read', { threadId: thread.threadId, includeTurns: false })) as { thread?: { path?: unknown } } | undefined;
            const readPath = typeof result?.thread?.path === 'string' ? result.thread.path : undefined;
            if (!isSameRollout(readPath, thread.relativePath)) {
                results.set(thread.threadId, { threadId: thread.threadId, indexed: false, error: `Codex already has this conversation at ${readPath ?? '<unknown>'}`, ...(readPath ? { existingPath: readPath } : {}) });
                continue;
            }
        } catch (err) {
            results.set(thread.threadId, { threadId: thread.threadId, indexed: false, error: err instanceof Error ? err.message : String(err) });
            continue;
        }
        if (thread.name) {
            try {
                await client.request('thread/name/set', { threadId: thread.threadId, name: thread.name });
            } catch (err) {
                // The name is not conversation content, so it counts as moved even if setting it fails.
                logger().warn(`could not set the name of ${thread.threadId}: ${err}`);
            }
        }
        read.push(thread);
    }
    return read;
}

/**
 * Conversation IDs in the index. Finds both archived and non-archived conversations.
 * If this CLI does not accept the check request, returns undefined, and the fact that `thread/read` read the moved file substitutes for the check.
 */
async function listIndexed(client: AppServerClient, threadIds: string[]): Promise<Set<string> | undefined> {
    const listed = new Set<string>();
    try {
        for (const ids of chunk(threadIds, LIST_PAGE_SIZE)) {
            for (const archived of [false, true]) {
                const page = (await client.request('thread/list', { includedThreadIds: ids, archived, useStateDbOnly: true, limit: LIST_PAGE_SIZE, sourceKinds: ALL_SOURCE_KINDS, modelProviders: [] })) as { data?: { id?: unknown }[] } | undefined;
                for (const item of page?.data ?? []) {
                    if (typeof item.id === 'string') {
                        listed.add(item.id);
                    }
                }
            }
        }
    } catch (err) {
        logger().warn(`could not list indexed threads, relying on thread/read: ${err}`);
        return undefined;
    }
    return listed;
}
