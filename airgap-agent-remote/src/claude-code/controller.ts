/**
 * 원격 Claude Code 명령 경계. 로컬 확장의 대화 기록 이전 요청을 처리한다.
 */

import { realpath, utimes } from 'node:fs/promises';
import * as os from 'node:os';

import type { ClaudeLocation, SetModifiedTimesResult } from 'airgap-agent-common/claude-code';
import { logger } from 'airgap-agent-common/logger';
import * as vscode from 'vscode';

import { CLAUDE_CONFIG_ENV, isInsideDir, parseLocationRequest, parseSetTimesRequest, projectsDir, resolveClaudeConfigDir } from './service';

const CLAUDE_SECTION = 'claudeCode';
const CLAUDE_ENVIRONMENT_KEY = 'environmentVariables';

/** 원격에서 실행되는 공식 확장이 CLI 에 줄 설정 디렉터리. */
function claudeConfigDir(): string {
    const setting = vscode.workspace.getConfiguration(CLAUDE_SECTION).get<unknown>(CLAUDE_ENVIRONMENT_KEY);
    return resolveClaudeConfigDir(setting, process.env[CLAUDE_CONFIG_ENV], os.homedir());
}

/** 원격 CLI 설정 디렉터리와 프로젝트 폴더의 실제 경로를 알려 준다. */
export async function claudeLocation(raw: unknown): Promise<ClaudeLocation> {
    const request = parseLocationRequest(raw);
    if (!request) {
        throw new Error('invalid claude location request');
    }
    let projectPath = request.projectPath;
    try {
        projectPath = await realpath(request.projectPath);
    } catch (err) {
        logger().warn(`realpath ${request.projectPath} failed: ${err}`);
    }
    const location = { configDir: claudeConfigDir(), projectPath };
    logger().info(`claude location config=${location.configDir} project=${location.projectPath}`);
    return location;
}

/** 대화 기록 파일의 수정 시각을 지정한다. 설정 디렉터리의 projects/ 아래 파일만 바꾼다. */
export async function setModifiedTimes(raw: unknown): Promise<SetModifiedTimesResult> {
    const request = parseSetTimesRequest(raw);
    if (!request) {
        throw new Error('invalid set modified times request');
    }
    const projects = projectsDir(claudeConfigDir());
    const failed: string[] = [];
    for (const file of request.files) {
        if (!isInsideDir(file.path, projects)) {
            failed.push(file.path);
            continue;
        }
        const time = new Date(file.mtimeMs);
        try {
            await utimes(file.path, time, time);
        } catch {
            failed.push(file.path);
        }
    }
    logger().info(`set modified times on ${request.files.length - failed.length} file(s), ${failed.length} failed`);
    return { failed };
}
