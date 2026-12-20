/**
 * 옛 Airlock 감지·정리의 OS/vscode 어댑터. 설치된 확장, 공식 확장 사용자 설정, 옛 저장소 파일을 읽고 쓰고,
 * 원격 호스트에 남은 옛 흔적은 원격 확장 명령으로 묻고 정리한다.
 */

import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';

import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import type { LegacyRemoteCleanup, LegacyRemoteData } from 'airgap-agent-common/legacy';
import * as vscode from 'vscode';

import { readTextFile, writeJsonFile } from '../core/files';
import type { AgentSettings, EnvironmentVariable, LegacyExtension, LegacySession } from './model';
import { findLegacyExtensions, legacySessionDirNames, legacySessionFileName, parseEnvironmentVariables, parseLegacyCodexCliPath, parseLegacyRemoteCleanup, parseLegacyRemoteData, parseLegacySession, parseLegacySessionList } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_WRAPPER_KEY = 'claudeProcessWrapper';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';
const CODEX_SECTION = 'chatgpt';
const CODEX_EXECUTABLE_KEY = 'cliExecutable';
/** 옛 Airlock 의 저장소 위치 설정. 옛 확장을 제거해도 사용자 설정 파일에 남아 있으면 읽을 수 있다. */
const LEGACY_SECTION = 'airlock';
const LEGACY_STORAGE_ROOT_KEY = 'storageRoot';
const TEXT_ENCODING = 'utf8';
const SESSION_LIST_VERSION = 1;

/** 이 프로필에서 켜져 있는 옛 Airlock 확장. 꺼진 확장은 실행되지 않으므로 목록에 없다. */
export function installedLegacyExtensions(): LegacyExtension[] {
    return findLegacyExtensions(vscode.extensions.all);
}

/** 설정 파일의 사용자 값을 읽는다. 창·워크스페이스 값이 아니라 사용자 설정 파일의 값이다. */
function userValue<T>(section: string, key: string): T | undefined {
    return vscode.workspace.getConfiguration(section).inspect<T>(key)?.globalValue;
}

/** 옛 Airlock 이 바꿨을 수 있는 공식 확장 사용자 설정을 읽는다. */
export function readAgentSettings(): AgentSettings {
    return {
        claudeWrapper: userValue<string>(CLAUDE_SECTION, CLAUDE_WRAPPER_KEY),
        claudeEnvironment: parseEnvironmentVariables(userValue<unknown>(CLAUDE_SECTION, CLAUDE_ENVIRONMENT_KEY)),
        codexExecutable: userValue<string>(CODEX_SECTION, CODEX_EXECUTABLE_KEY),
    };
}

/** 옛 Airlock 의 airlock.storageRoot 사용자 설정. 비어 있으면 undefined. */
export function legacyStorageRootOverride(): string | undefined {
    const value = userValue<unknown>(LEGACY_SECTION, LEGACY_STORAGE_ROOT_KEY);
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** 공식 확장 설정이 바뀌었는지 확인할 때 쓰는 설정 이름. */
export const WATCHED_SETTINGS: readonly string[] = [`${CLAUDE_SECTION}.${CLAUDE_WRAPPER_KEY}`, `${CLAUDE_SECTION}.${CLAUDE_ENVIRONMENT_KEY}`, `${CODEX_SECTION}.${CODEX_EXECUTABLE_KEY}`];

/** claudeCode.claudeProcessWrapper 사용자 설정을 지운다. Claude Code 확장이 없어 설정이 등록되지 않았으면 VS Code 가 거부한다. */
export async function clearClaudeWrapper(): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(CLAUDE_WRAPPER_KEY, undefined, vscode.ConfigurationTarget.Global);
}

/** claudeCode.environmentVariables 사용자 설정을 기록한다. 비어 있으면 설정을 지운다. */
export async function writeClaudeEnvironment(variables: EnvironmentVariable[]): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(CLAUDE_ENVIRONMENT_KEY, variables.length > 0 ? variables : undefined, vscode.ConfigurationTarget.Global);
}

/** chatgpt.cliExecutable 사용자 설정을 지운다. Codex 확장이 없어 설정이 등록되지 않았으면 VS Code 가 거부한다. */
export async function clearCodexExecutable(): Promise<void> {
    await vscode.workspace.getConfiguration(CODEX_SECTION).update(CODEX_EXECUTABLE_KEY, undefined, vscode.ConfigurationTarget.Global);
}

/** 옛 Codex wrapper 설정 파일에서 사용자 CLI 경로를 읽는다. 없거나 읽을 수 없으면 undefined. */
export async function readLegacyCodexCliPath(configFile: string): Promise<string | undefined> {
    try {
        return parseLegacyCodexCliPath(JSON.parse(await readFile(configFile, TEXT_ENCODING)));
    } catch {
        return undefined;
    }
}

/** 옛 저장소의 shadows 폴더에서 세션 메타데이터를 읽는다. 폴더가 없으면 빈 목록. */
export async function readLegacySessions(shadowsDir: string): Promise<LegacySession[]> {
    let names: string[];
    try {
        names = await readdir(shadowsDir);
    } catch {
        return [];
    }
    const sessions: LegacySession[] = [];
    for (const dirName of legacySessionDirNames(names)) {
        try {
            const session = parseLegacySession(dirName, await readFile(path.join(shadowsDir, legacySessionFileName(dirName)), TEXT_ENCODING));
            if (session) {
                sessions.push(session);
            }
        } catch {
            // 읽을 수 없는 파일은 건너뛴다.
        }
    }
    return sessions;
}

/** 이 확장 저장소에 복사해 둔 옛 세션 목록을 읽는다. 없으면 빈 목록. */
export async function readSavedSessions(file: string): Promise<LegacySession[]> {
    const text = await readTextFile(file);
    return text === undefined ? [] : parseLegacySessionList(text);
}

/** 옛 세션 목록을 이 확장 저장소에 기록한다. 쓰다 만 내용을 남기지 않도록 임시 파일에 쓴 뒤 이름을 바꾼다. */
export async function writeSavedSessions(file: string, sessions: LegacySession[]): Promise<void> {
    await writeJsonFile(file, { version: SESSION_LIST_VERSION, sessions });
}

/** 이 창의 원격 호스트에 남은 옛 Codex 디렉터리와 옛 exec-server 상태를 원격 확장에 묻는다. 응답 형식이 다르면 undefined. */
export async function legacyRemoteData(): Promise<LegacyRemoteData | undefined> {
    return parseLegacyRemoteData(await vscode.commands.executeCommand<unknown>(LEGACY_REMOTE_DATA_COMMAND));
}

/** 이 창의 원격 호스트에 남은 옛 Codex 디렉터리를 원격 확장이 정리하게 한다. 응답 형식이 다르면 undefined. */
export async function cleanLegacyRemoteData(): Promise<LegacyRemoteCleanup | undefined> {
    return parseLegacyRemoteCleanup(await vscode.commands.executeCommand<unknown>(CLEAN_LEGACY_REMOTE_DATA_COMMAND));
}
