/**
 * 원격 Claude Code 위치 확인 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 원격에서 실행되는 공식 확장은 claudeCode.environmentVariables 를 CLI 환경에 더한다. 그래서 CLI 설정 디렉터리는
 * 그 설정의 CLAUDE_CONFIG_DIR, 원격 확장 호스트 환경의 CLAUDE_CONFIG_DIR, ~/.claude 순으로 정한다.
 * 원격은 Linux·macOS 만 대상으로 하므로 경로는 POSIX 로 다룬다.
 */

import { posix } from 'node:path';

import type { ClaudeLocationRequest, ModifiedTime, SetModifiedTimesRequest } from 'airgap-agent-common/claude-code';

/** CLI 설정 디렉터리를 바꾸는 환경변수. */
export const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
/** 환경변수가 없을 때 CLI 가 쓰는 홈 아래 설정 디렉터리 이름. */
export const DEFAULT_CONFIG_DIR_NAME = '.claude';
/** 설정 디렉터리 안의 대화 기록 폴더 이름. */
export const PROJECTS_DIR = 'projects';

function absolutePath(value: unknown): string | undefined {
    return typeof value === 'string' && posix.isAbsolute(value.trim()) ? posix.normalize(value.trim()) : undefined;
}

/** claudeCode.environmentVariables 설정 값에서 CLAUDE_CONFIG_DIR 를 찾는다. 형식이 다르거나 절대경로가 아니면 undefined. */
function configDirFromSetting(variables: unknown): string | undefined {
    if (!Array.isArray(variables)) {
        return undefined;
    }
    const entry = variables.find((item) => (item as { name?: unknown } | null)?.name === CLAUDE_CONFIG_ENV) as { value?: unknown } | undefined;
    return absolutePath(entry?.value);
}

/** 원격 CLI 설정 디렉터리. 공식 확장 설정, 환경변수, 홈 순으로 정한다. 로컬 경로(Windows 경로 등)가 넘어온 값은 쓰지 않는다. */
export function resolveClaudeConfigDir(settingVariables: unknown, envValue: string | undefined, home: string): string {
    return configDirFromSetting(settingVariables) ?? absolutePath(envValue) ?? posix.join(home, DEFAULT_CONFIG_DIR_NAME);
}

/** 대화 기록 폴더(`<설정 디렉터리>/projects`). */
export function projectsDir(configDir: string): string {
    return posix.join(configDir, PROJECTS_DIR);
}

/** child 가 dir 아래(같은 경로 제외)에 있는지 확인한다. `..` 로 벗어나는 경로는 아래로 보지 않는다. */
export function isInsideDir(child: string, dir: string): boolean {
    const relative = posix.relative(dir, posix.normalize(child));
    return relative !== '' && !relative.startsWith('..') && !posix.isAbsolute(relative);
}

/** 위치 확인 요청을 검증한다. 형식이 다르면 undefined. */
export function parseLocationRequest(raw: unknown): ClaudeLocationRequest | undefined {
    const projectPath = absolutePath((raw as { projectPath?: unknown } | null)?.projectPath);
    return projectPath ? { projectPath } : undefined;
}

function isModifiedTime(value: unknown): value is ModifiedTime {
    const item = value as ModifiedTime | null;
    return typeof item === 'object' && item !== null && typeof item.path === 'string' && posix.isAbsolute(item.path) && Number.isFinite(item.mtimeMs);
}

/** 수정 시각 지정 요청을 검증한다. 형식이 다른 항목이 하나라도 있으면 undefined. */
export function parseSetTimesRequest(raw: unknown): SetModifiedTimesRequest | undefined {
    const files = (raw as { files?: unknown } | null)?.files;
    if (!Array.isArray(files) || !files.every(isModifiedTime)) {
        return undefined;
    }
    return { files: files.map((file) => ({ path: posix.normalize(file.path), mtimeMs: file.mtimeMs })) };
}
