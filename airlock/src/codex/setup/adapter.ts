/**
 * Codex 공식 확장 사용자 설정과 wrapper 설정 파일 어댑터.
 *
 * chatgpt.cliExecutable 은 application 범위라 원격 창에서도 로컬 사용자 설정이 적용된다.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';

import * as vscode from 'vscode';

import type { CodexWrapperConfig } from './service';
import { parseWrapperConfig } from './service';

const CODEX_SECTION = 'chatgpt';
const CLI_EXECUTABLE_KEY = 'cliExecutable';
const TEXT_ENCODING = 'utf8';
const JSON_INDENT = 4;
const TEMP_SUFFIX = '.tmp';

/** 사용자 설정에 저장된 chatgpt.cliExecutable 값. */
export function userCliExecutableSetting(): string | undefined {
    return vscode.workspace.getConfiguration(CODEX_SECTION).inspect<string>(CLI_EXECUTABLE_KEY)?.globalValue;
}

/** chatgpt.cliExecutable 사용자 설정을 기록한다. Codex 공식 확장이 설치되지 않았으면 VS Code 가 거부한다. */
export async function writeUserCliExecutableSetting(executable: string): Promise<void> {
    await vscode.workspace.getConfiguration(CODEX_SECTION).update(CLI_EXECUTABLE_KEY, executable, vscode.ConfigurationTarget.Global);
}

/** wrapper 설정 파일을 읽는다. 없거나 읽을 수 없으면 빈 설정. */
export async function readWrapperConfig(file: string): Promise<CodexWrapperConfig> {
    try {
        return parseWrapperConfig(JSON.parse(await readFile(file, TEXT_ENCODING)));
    } catch {
        return {};
    }
}

/** wrapper 설정 파일을 기록한다. 실행 중인 wrapper 가 쓰다 만 내용을 읽지 않도록 임시 파일에 쓴 뒤 이름을 바꾼다. */
export async function writeWrapperConfig(file: string, config: CodexWrapperConfig): Promise<void> {
    const temp = `${file}${TEMP_SUFFIX}`;
    await writeFile(temp, `${JSON.stringify(config, null, JSON_INDENT)}\n`, TEXT_ENCODING);
    await rename(temp, file);
}
