/**
 * 채팅 파일 링크용 대리 파일 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * 공식 확장은 채팅의 파일 링크를 cwd(shadow) 기준 로컬 경로로만 연다. airlock 은 프록시 툴이 다룬 원격 파일마다
 * shadow 안 같은 상대경로에 대리 파일을 두고, 대리 파일이 편집기에 열리면 같은 위치의 원격 파일로 바꿔 연다.
 */

import { posix } from 'node:path';

import type { GrepOutputMode } from '../mcp/model';
import { PROJECT_INSTRUCTIONS_FILE, PROJECT_MCP_CONFIG_FILE, PROJECT_SETTINGS_DIR } from '../../shadow/service';
import type { RemoteFileHint } from './model';

/** 줄 수를 모르는 파일의 대리 파일 줄 수. 링크의 줄 위치(#L120)가 대리 파일에서 잘리지 않게 한다. */
export const DEFAULT_PLACEHOLDER_LINES = 10_000;
/** 대리 파일의 최대 줄 수. */
export const MAX_PLACEHOLDER_LINES = 200_000;
/** 한 번의 툴 호출에서 대리 파일을 만드는 최대 파일 수. Grep 기본 head_limit 과 같다. */
export const MAX_HINTS_PER_CALL = 250;
/** 대리 파일 첫 줄의 시작 문구. */
export const PLACEHOLDER_PREFIX = 'Airlock placeholder for the remote file';

/** shadow 루트에서 airlock 이 쓰거나 CLI 가 설정으로 읽는 항목. 대리 파일을 만들지 않는다. */
const RESERVED_ROOT_ENTRIES: readonly string[] = [PROJECT_INSTRUCTIONS_FILE, PROJECT_SETTINGS_DIR, PROJECT_MCP_CONFIG_FILE];
/** CLI 가 지침으로 읽을 수 있는 파일 이름. 대리 파일을 빈 파일로 만들어 지침에 섞이지 않게 한다. */
const INSTRUCTION_FILE_NAMES: readonly string[] = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md'];
const PARENT_DIR = '..';
const LINE_BREAK = '\n';
/** Grep content 결과 줄의 "경로:줄번호:" 부분. 경로는 원격 절대경로다. */
const GREP_MATCH_LINE = /^(\/.+?):(\d+):/;
/** Grep count 결과 줄의 "경로:개수" 형식. */
const GREP_COUNT_LINE = /^(\/.+):\d+$/;

/**
 * 원격 파일에 대응하는 대리 파일의 shadow 기준 상대경로(POSIX)를 반환한다.
 * 원격 프로젝트 밖의 파일, 프로젝트 루트 자체, 예약된 항목이면 undefined 를 반환한다.
 */
export function placeholderRelativePath(remotePath: string, remoteRoot: string): string | undefined {
    const rel = posix.relative(remoteRoot, posix.normalize(remotePath));
    const first = rel.split(posix.sep)[0];
    if (rel === '' || first === PARENT_DIR || posix.isAbsolute(rel) || RESERVED_ROOT_ENTRIES.includes(first)) {
        return undefined;
    }
    return rel;
}

/** 텍스트의 줄 수. 마지막 줄바꿈 뒤의 빈 줄은 세지 않는다. */
export function countLines(text: string): number {
    if (text === '') {
        return 0;
    }
    const breaks = text.split(LINE_BREAK).length - 1;
    return text.endsWith(LINE_BREAK) ? breaks : breaks + 1;
}

/**
 * 대리 파일 내용을 만든다. 첫 줄은 안내 문구, 나머지는 빈 줄이다.
 * 줄 수를 알면 그만큼, 모르면 기본 줄 수만큼 두어 링크의 줄 위치가 유지되게 한다. 지침 파일은 빈 파일로 둔다.
 */
export function placeholderText(remotePath: string, lines: number | undefined): string {
    if (INSTRUCTION_FILE_NAMES.includes(posix.basename(remotePath))) {
        return '';
    }
    const count = Math.min(Math.max(lines ?? 0, DEFAULT_PLACEHOLDER_LINES), MAX_PLACEHOLDER_LINES);
    return `${PLACEHOLDER_PREFIX} ${remotePath}. Opening it in an editor opens the remote file; read the real content with mcp__airlock__Read.${LINE_BREAK.repeat(count)}`;
}

/** Glob 결과(원격 절대경로 목록)에서 파일 정보를 만든다. */
export function hintsFromPaths(paths: readonly string[]): RemoteFileHint[] {
    return paths.slice(0, MAX_HINTS_PER_CALL).map((path) => ({ path }));
}

/**
 * Grep 결과에서 파일 정보를 만든다. 출력 형식마다 줄 모양이 다르다.
 * content 는 일치한 줄("경로:줄:")만 보고 가장 큰 줄 번호를 줄 수 힌트로 쓴다. 문맥 줄("경로-줄-")은 경로와 구분할 수 없어 건너뛴다.
 */
export function hintsFromGrepOutput(lines: readonly string[], mode: GrepOutputMode): RemoteFileHint[] {
    const found = new Map<string, number | undefined>();
    for (const line of lines) {
        if (mode === 'content') {
            const match = GREP_MATCH_LINE.exec(line);
            if (match) {
                found.set(match[1], Math.max(found.get(match[1]) ?? 0, Number(match[2])));
            }
            continue;
        }
        const path = mode === 'count' ? GREP_COUNT_LINE.exec(line)?.[1] : line;
        if (path !== undefined && path.startsWith(posix.sep)) {
            found.set(path, undefined);
        }
    }
    return [...found.entries()].slice(0, MAX_HINTS_PER_CALL).map(([path, lines]) => ({ path, lines }));
}
