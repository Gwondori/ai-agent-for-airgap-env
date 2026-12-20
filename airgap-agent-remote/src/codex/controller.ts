/**
 * 원격 Codex 명령 경계. 로컬 확장의 Codex 대화 기록 이전 요청을 처리한다.
 *
 * 색인 갱신 순서: 옮긴 파일에 원래 수정 시각 지정 → 공식 확장의 CLI 를 app-server 로 실행 → 대화마다 thread/read 로 읽혀 색인에 넣기
 * (이름이 있으면 thread/name/set) → thread/list 로 색인에서 다시 찾기. 색인에서 찾은 대화만 확인된 것으로 알린다.
 * thread/read 는 색인에 없는 대화 파일을 sessions/·archived_sessions/ 에서 찾아 색인에 넣고, 파일은 바꾸지 않는다(CLI 0.179 확인).
 */

import { constants, realpathSync } from 'node:fs';
import { access, utimes } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CodexIndexedThread, CodexIndexResult, CodexIndexThread, CodexLocation } from 'airgap-agent-common/codex';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { AppServerClient, probeShellHome } from './adapter';
import { chunk, cliRelativePath, CODEX_EXTENSION_ID, CODEX_HOME_ENV, isSameRollout, parseIndexRequest, resolveCodexHome, rolloutPath, shouldProbeShell } from './service';

/** 공식 Codex 확장의 설정 이름. 사용자가 CLI 를 직접 지정하면 확장은 그 CLI 를 실행한다. */
const CODEX_SECTION = 'chatgpt';
const CLI_EXECUTABLE_KEY = 'cliExecutable';
const SHELL_ENV = 'SHELL';
const RUST_LOG_ENV = 'RUST_LOG';
const RUST_LOG_LEVEL = 'warn';
const CLIENT_NAME = 'airgap_agent';
const CLIENT_TITLE = 'AI Agent for Airgap Env';
/** thread/list 의 includedThreadIds 최대 개수. */
const LIST_PAGE_SIZE = 100;
/** 색인 확인에서 빼지 않을 대화 종류. 생략하면 대화형만 찾으므로 모두 넣는다(app-server v2 ThreadSourceKind). */
const ALL_SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

/** 원격 공식 Codex 확장이 쓸 Codex 홈. */
async function resolveHome(): Promise<string> {
    const env = process.env[CODEX_HOME_ENV] || undefined;
    const shell = process.env[SHELL_ENV];
    const probe = shell && shouldProbeShell(env, vscode.env.remoteName, shell) ? await probeShellHome(shell) : undefined;
    return resolveCodexHome(env, probe, os.homedir(), (value) => realpathSync.native(value));
}

async function isExecutable(file: string): Promise<boolean> {
    try {
        await access(file, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** 원격 공식 Codex 확장과 그 확장이 실행하는 CLI. 사용자가 지정한 CLI 가 없으면 확장에 들어 있는 CLI 다. */
async function findCli(): Promise<Omit<CodexLocation, 'codexHome'>> {
    const extension = vscode.extensions.getExtension(CODEX_EXTENSION_ID);
    if (!extension) {
        return {};
    }
    const version = typeof extension.packageJSON?.version === 'string' ? extension.packageJSON.version : undefined;
    const configured = vscode.workspace.getConfiguration(CODEX_SECTION).get<unknown>(CLI_EXECUTABLE_KEY);
    const relative = cliRelativePath(process.platform, process.arch);
    const candidates = [typeof configured === 'string' ? configured.trim() : '', relative ? path.join(extension.extensionPath, relative) : ''].filter((value) => value.length > 0);
    for (const candidate of candidates) {
        if (await isExecutable(candidate)) {
            return { cliPath: candidate, ...(version ? { extensionVersion: version } : {}) };
        }
    }
    logger().warn(`no runnable Codex CLI in ${candidates.join(', ') || '<none>'}`);
    return version ? { extensionVersion: version } : {};
}

/** 원격 Codex 홈과 공식 확장의 CLI 를 알려 준다. */
export async function codexLocation(): Promise<CodexLocation> {
    const location: CodexLocation = { codexHome: await resolveHome(), ...(await findCli()) };
    logger().info(`codex location home=${location.codexHome} cli=${location.cliPath ?? '<none>'} extension=${location.extensionVersion ?? '<none>'}`);
    return location;
}

/** 옮긴 대화를 원격 Codex 색인에 넣고 확인한다. clientVersion 은 app-server 에 알릴 이 확장의 버전이다. */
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
    const client = AppServerClient.start(cliPath, { [CODEX_HOME_ENV]: codexHome, [RUST_LOG_ENV]: RUST_LOG_LEVEL }, os.homedir());
    try {
        await client.request('initialize', { clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: clientVersion }, capabilities: { experimentalApi: true } });
        client.notify('initialized');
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
 * 대화마다 thread/read 로 읽혀 색인에 넣고 이름을 옮긴다. Codex 가 다른 파일을 읽었으면(같은 ID 의 대화가 이미 있으면) 실패로 둔다.
 * 읽은 대화를 반환한다.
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
                // 이름은 대화 내용이 아니므로 실패해도 옮긴 것으로 본다.
                logger().warn(`could not set the name of ${thread.threadId}: ${err}`);
            }
        }
        read.push(thread);
    }
    return read;
}

/**
 * 색인에 있는 대화 ID. 보관한 대화와 보관하지 않은 대화를 모두 찾는다.
 * 이 CLI 가 확인 요청을 받지 않으면 undefined 를 반환하고, thread/read 가 옮긴 파일을 읽은 것으로 확인을 대신한다.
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
