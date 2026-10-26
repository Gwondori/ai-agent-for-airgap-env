/**
 * Codex 설치·초기 설정 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * Codex 공식 확장에는 wrapper 에 환경변수를 넘기는 설정이 없으므로, wrapper 설정은 실행 파일 옆 JSON 파일로 넘긴다.
 */

import { posix, win32 } from 'node:path';

import type { WrapperStems } from '../../setup/model';

/** Codex wrapper 실행 파일 이름(확장자 제외). */
export const CODEX_WRAPPER_STEM = 'airlock-codex-wrapper';
/** chatgpt.cliExecutable 설정 판단 기준. */
export const CODEX_WRAPPER_STEMS: WrapperStems = { wrapper: CODEX_WRAPPER_STEM, cli: 'codex' };

/** wrapper 설정 파일 확장자. airlock-codex-wrapper 는 실행 파일 이름에 .json 을 붙인 파일을 읽는다. */
const WRAPPER_CONFIG_EXTENSION = '.json';

/** extensionsDirs 에 남기는 최대 폴더 수. VS Code 설치(기본, 포터블 등)마다 하나씩 쌓인다. */
const MAX_EXTENSIONS_DIRS = 4;

/**
 * airlock-codex-wrapper 설정 파일 내용. 필드는 airlock-codex-wrapper 의 WrapperConfig(src/config/model.rs)와 같다.
 * wrapper 는 모르는 필드가 있으면 설정 전체를 무시하므로 이 필드들만 둔다.
 */
export interface CodexWrapperConfig {
    /** 실행할 codex CLI. 없으면 wrapper 가 공식 확장의 번들 CLI 를 찾는다. */
    cliPath?: string;
    /**
     * 공식 Codex 확장을 찾을 VS Code 확장 폴더. wrapper 는 기본 위치(~/.vscode/extensions)보다 먼저 찾는다.
     * VS Code 를 --extensions-dir 이나 포터블 모드로 실행하면 확장이 기본 위치에 없고, 그 위치를 알려주는 환경변수도 없다.
     */
    extensionsDirs?: string[];
    /** 로그 디렉터리. 없으면 <로컬 데이터>/airlock/logs. */
    logDir?: string;
    logLevel?: string;
}

/** wrapper 설정 파일 이름. */
export function wrapperConfigFileName(stem: string): string {
    return `${stem}${WRAPPER_CONFIG_EXTENSION}`;
}

/** 파일 내용에서 wrapper 가 아는 필드만 꺼낸다. 형식이 다르면 빈 설정으로 본다. */
export function parseWrapperConfig(raw: unknown): CodexWrapperConfig {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return {};
    }
    const source = raw as Record<string, unknown>;
    const config: CodexWrapperConfig = {};
    for (const key of ['cliPath', 'logDir', 'logLevel'] as const) {
        if (typeof source[key] === 'string' && source[key] !== '') {
            config[key] = source[key] as string;
        }
    }
    const dirs = source.extensionsDirs;
    if (Array.isArray(dirs)) {
        const valid = dirs.filter((dir): dir is string => typeof dir === 'string' && dir !== '');
        if (valid.length > 0) {
            config.extensionsDirs = valid;
        }
    }
    return config;
}

function samePath(left: string, right: string, windows: boolean): boolean {
    return windows ? win32.normalize(left).toLowerCase() === win32.normalize(right).toLowerCase() : posix.normalize(left) === posix.normalize(right);
}

/**
 * 공식 Codex 확장이 실제로 설치된 확장 폴더를 extensionsDirs 맨 앞에 둔다. 다른 VS Code 설치가 기록한 폴더는 뒤에 남긴다.
 * 같은 wrapper 를 여러 VS Code 설치가 함께 쓰므로, 지금 확장을 실행하는 설치의 폴더를 먼저 찾게 한다.
 */
export function withExtensionsDir(config: CodexWrapperConfig, dir: string, windows: boolean): { config: CodexWrapperConfig; changed: boolean } {
    const existing = config.extensionsDirs ?? [];
    const dirs = [dir, ...existing.filter((other) => !samePath(other, dir, windows))].slice(0, MAX_EXTENSIONS_DIRS);
    const changed = dirs.length !== existing.length || dirs.some((value, index) => value !== existing[index]);
    return { config: { ...config, extensionsDirs: dirs }, changed };
}

/**
 * wrapper 설정을 airlock 이 정하는 값으로 맞춘다. 사용자가 둔 값은 유지한다.
 * - migrateCliPath: chatgpt.cliExecutable 이 codex CLI 를 직접 가리키던 경우 그 CLI 를 계속 쓰도록 cliPath 로 옮긴다. 이미 cliPath 가 있으면 그대로 둔다.
 * - logDir: airlock.storageRoot 를 지정한 경우 그 아래 logs 를 쓴다. 사용자가 이미 지정했으면 그대로 둔다.
 */
export function mergeWrapperConfig(existing: CodexWrapperConfig, migrateCliPath: string | undefined, logDir: string | undefined): { config: CodexWrapperConfig; changed: boolean } {
    const config = { ...existing };
    if (migrateCliPath !== undefined && config.cliPath === undefined) {
        config.cliPath = migrateCliPath;
    }
    if (logDir !== undefined && config.logDir === undefined) {
        config.logDir = logDir;
    }
    return { config, changed: config.cliPath !== existing.cliPath || config.logDir !== existing.logDir };
}
