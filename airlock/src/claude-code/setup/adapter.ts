/**
 * Claude Code 공식 확장 사용자 설정 어댑터. claudeCode.claudeProcessWrapper 와 claudeCode.environmentVariables 를 읽고 쓴다.
 */

import * as vscode from 'vscode';

import type { EnvironmentVariable } from '../selfcheck/model';
import { parseEnvironmentVariables } from '../selfcheck/service';

const CLAUDE_SECTION = 'claudeCode';
const WRAPPER_KEY = 'claudeProcessWrapper';
const ENVIRONMENT_KEY = 'environmentVariables';

/** 사용자 설정에 저장된 claudeProcessWrapper 값. 창 범위 값이 아니라 사용자 설정 파일의 값이다. */
export function userWrapperSetting(): string | undefined {
    return vscode.workspace.getConfiguration(CLAUDE_SECTION).inspect<string>(WRAPPER_KEY)?.globalValue;
}

/** 사용자 설정에 저장된 claudeCode.environmentVariables. */
export function userEnvironmentSetting(): EnvironmentVariable[] {
    return parseEnvironmentVariables(vscode.workspace.getConfiguration(CLAUDE_SECTION).inspect(ENVIRONMENT_KEY)?.globalValue);
}

/** claudeProcessWrapper 사용자 설정을 기록한다. */
export async function writeUserWrapperSetting(wrapper: string): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(WRAPPER_KEY, wrapper, vscode.ConfigurationTarget.Global);
}

/** claudeCode.environmentVariables 사용자 설정을 기록한다. */
export async function writeUserEnvironmentSetting(variables: EnvironmentVariable[]): Promise<void> {
    await vscode.workspace.getConfiguration(CLAUDE_SECTION).update(ENVIRONMENT_KEY, variables, vscode.ConfigurationTarget.Global);
}
