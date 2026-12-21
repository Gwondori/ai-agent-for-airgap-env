/**
 * 원격 Claude Code 위치 확인 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 원격에서 실행되는 공식 확장은 claudeCode.environmentVariables 를 CLI 환경에 더한다. 그래서 CLI 설정 디렉터리는
 * 그 설정의 CLAUDE_CONFIG_DIR, 원격 확장 호스트 환경의 CLAUDE_CONFIG_DIR, ~/.claude 순으로 정한다.
 * 원격은 Linux·macOS 만 대상으로 하므로 경로는 POSIX 로 다룬다.
 */

import { posix } from 'node:path';

import type { ClaudeLocationRequest, ClaudeRetention, ClaudeRetentionSource, ModifiedTime, SetModifiedTimesRequest } from 'airgap-agent-common/claude-code';

/** CLI 설정 디렉터리를 바꾸는 환경변수. */
export const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
/** 환경변수가 없을 때 CLI 가 쓰는 홈 아래 설정 디렉터리 이름. */
export const DEFAULT_CONFIG_DIR_NAME = '.claude';
/** 설정 디렉터리 안의 대화 기록 폴더 이름. */
export const PROJECTS_DIR = 'projects';

/** 대화 보관 기간 설정 키와, 설정이 없을 때 CLI 가 쓰는 값(CLI 2.1.353 에서 확인). CLI 는 1 미만을 받지 않는다. */
export const CLEANUP_PERIOD_KEY = 'cleanupPeriodDays';
export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
const MIN_CLEANUP_PERIOD_DAYS = 1;
/** 사용자·프로젝트 설정 파일 이름과 프로젝트 설정 폴더. */
export const SETTINGS_FILE = 'settings.json';
export const LOCAL_SETTINGS_FILE = 'settings.local.json';
export const PROJECT_SETTINGS_DIR = '.claude';
/** 관리자 정책 파일과 추가 정책 폴더(사전순으로 합치며 뒤의 파일이 앞을 덮는다). */
export const MANAGED_SETTINGS_FILE = 'managed-settings.json';
export const MANAGED_DROP_IN_DIR = 'managed-settings.d';
const JSON_EXTENSION = '.json';
/** 원격 OS 별 관리자 정책 폴더. CLI 실행 파일에 들어 있는 경로다. 원격은 Linux·macOS 만 대상으로 한다. */
const MANAGED_SETTINGS_DIRS: Readonly<Record<string, string>> = {
    linux: '/etc/claude-code',
    darwin: '/Library/Application Support/ClaudeCode',
};

/** 보관 기간을 찾아볼 설정 파일 하나. */
export interface RetentionCandidate {
    source: ClaudeRetentionSource;
    file: string;
}

/** 원격 OS 의 관리자 정책 폴더. 대상이 아닌 OS 면 undefined. */
export function managedSettingsDir(platform: string): string | undefined {
    return MANAGED_SETTINGS_DIRS[platform];
}

/**
 * 보관 기간을 찾아볼 설정 파일을 우선순위가 높은 것부터 나열한다.
 * dropIns 는 관리자 추가 정책 폴더의 파일 이름이다. 사전순으로 뒤의 파일이 앞을 덮으므로 거꾸로 먼저 본다.
 */
export function retentionCandidates(configDir: string, projectPath: string, managedDir: string | undefined, dropIns: string[]): RetentionCandidate[] {
    const candidates: RetentionCandidate[] = [];
    if (managedDir) {
        const files = dropIns.filter((name) => name.endsWith(JSON_EXTENSION)).sort().reverse();
        candidates.push(...files.map((name) => ({ source: 'managed' as const, file: posix.join(managedDir, MANAGED_DROP_IN_DIR, name) })));
        candidates.push({ source: 'managed', file: posix.join(managedDir, MANAGED_SETTINGS_FILE) });
    }
    candidates.push({ source: 'local', file: posix.join(projectPath, PROJECT_SETTINGS_DIR, LOCAL_SETTINGS_FILE) });
    candidates.push({ source: 'project', file: posix.join(projectPath, PROJECT_SETTINGS_DIR, SETTINGS_FILE) });
    candidates.push({ source: 'user', file: posix.join(configDir, SETTINGS_FILE) });
    return candidates;
}

/** 설정 파일 내용에서 보관 기간을 읽는다. 없거나 CLI 가 받지 않는 값이면 undefined. */
export function cleanupPeriodOf(text: string): number | undefined {
    let value: unknown;
    try {
        value = (JSON.parse(text) as Record<string, unknown> | null)?.[CLEANUP_PERIOD_KEY];
    } catch {
        return undefined;
    }
    return typeof value === 'number' && Number.isInteger(value) && value >= MIN_CLEANUP_PERIOD_DAYS ? value : undefined;
}

/** 우선순위 순 후보와 그 내용(읽지 못한 파일은 undefined)으로 실제 보관 기간을 정한다. */
export function resolveRetention(candidates: RetentionCandidate[], texts: (string | undefined)[], configDir: string): ClaudeRetention {
    const userSettingsFile = posix.join(configDir, SETTINGS_FILE);
    for (let index = 0; index < candidates.length; index++) {
        const text = texts[index];
        const days = text === undefined ? undefined : cleanupPeriodOf(text);
        if (days !== undefined) {
            return { days, source: candidates[index].source, file: candidates[index].file, userSettingsFile };
        }
    }
    return { days: DEFAULT_CLEANUP_PERIOD_DAYS, source: 'default', userSettingsFile };
}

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
