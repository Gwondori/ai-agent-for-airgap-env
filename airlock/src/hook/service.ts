/**
 * CLI 훅 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * airlock 은 shadow 프로젝트 설정에 HTTP 훅을 등록한다. CLI 는 wrapper 와 무관하게 cwd(shadow) 의 프로젝트 설정을 읽으므로
 * 공식 확장이 세션을 어떻게 시작해도 훅이 호출된다.
 * - PreToolUse(airlock Edit/Write): 승인 전에 변경 내용을 diff 편집기로 보여준다.
 * - Stop: 마지막 응답의 파일 링크마다 대리 파일을 미리 만든다.
 */

import { posix } from 'node:path';

import { bearerHeader } from '../mcp/service';
import type { HookSettings } from './model';

/** 훅 요청 경로. */
export const PRE_TOOL_USE_PATH = '/hook/pre-tool-use';
export const STOP_PATH = '/hook/stop';
/** 훅이 응답을 기다리는 최대 시간(초). airlock 은 바로 응답하고 작업은 따로 처리한다. */
export const HOOK_TIMEOUT_SECONDS = 5;
/** 한 응답에서 대리 파일을 만드는 최대 링크 수. */
export const MAX_LINKS_PER_MESSAGE = 100;

/** diff 를 보여줄 airlock 툴. */
const EDIT_TOOL_MATCHER = 'mcp__airlock__(Edit|Write)';
const HTTP_HOOK_TYPE = 'http';
/**
 * MCP 툴에도 권한 확인이 뜨지 않는 권한 모드. 이 모드에서는 승인 전 diff 를 띄우지 않는다.
 * acceptEdits 는 내장 편집 툴만 자동 승인하고, auto 도 MCP 툴 호출에 확인을 띄울 수 있으므로 넣지 않는다 (CLI 2.1.303 확인).
 */
const NO_PROMPT_MODES: readonly string[] = ['bypassPermissions', 'dontAsk'];
/** 마크다운 링크의 대상. `[텍스트](대상)` 또는 `[텍스트](<대상>)`. */
const MARKDOWN_LINK = /\]\(<?([^)\s>]+)>?\)/g;
/** 대상 끝의 줄 위치. `#L10`, `#L10-L20`, `:10`, `:10-20`. 공식 확장의 링크 해석과 같은 모양이다. */
const LOCATION_SUFFIX = /(?:[:#]L?\d+(?:-L?\d+)?)$/;
/** 스킴(`https:`, `vscode-remote:` 등)이나 Windows 드라이브로 시작하는 대상. */
const SCHEME_OR_DRIVE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const HEADING_SEPARATOR = '#';
const PARENT_DIR = '..';

/** airlock.editPreview 설정 값. */
export type EditPreviewMode = 'whenAsked' | 'always' | 'never';
const EDIT_PREVIEW_MODES: readonly EditPreviewMode[] = ['whenAsked', 'always', 'never'];

/** shadow 프로젝트 설정에 넣을 훅 항목을 만든다. */
export function buildHookSettings(baseUrl: string, token: string): HookSettings {
    const hook = (path: string) => ({ type: HTTP_HOOK_TYPE, url: `${baseUrl}${path}`, headers: { Authorization: bearerHeader(token) }, timeout: HOOK_TIMEOUT_SECONDS });
    return {
        PreToolUse: [{ matcher: EDIT_TOOL_MATCHER, hooks: [hook(PRE_TOOL_USE_PATH)] }],
        Stop: [{ hooks: [hook(STOP_PATH)] }],
    };
}

/** 설정 값을 편집 미리보기 모드로 변환한다. 알 수 없는 값은 기본값으로 본다. */
export function parseEditPreviewMode(value: unknown): EditPreviewMode {
    return EDIT_PREVIEW_MODES.find((mode) => mode === value) ?? 'whenAsked';
}

/** 현재 권한 모드에서 편집 미리보기를 띄울지 정한다. */
export function shouldPreviewEdit(setting: EditPreviewMode, permissionMode: string | undefined): boolean {
    if (setting === 'never') {
        return false;
    }
    return setting === 'always' || permissionMode === undefined || !NO_PROMPT_MODES.includes(permissionMode);
}

/**
 * 응답 본문의 마크다운 링크에서 원격 프로젝트 안의 파일 경로를 뽑는다.
 * 상대경로는 원격 프로젝트 루트 기준으로 해석하고, 줄 위치와 제목 앵커는 떼어낸다. 스킴이 있는 링크와 프로젝트 밖 경로는 버린다.
 */
export function extractLinkedPaths(text: string, remoteRoot: string): string[] {
    const found = new Set<string>();
    for (const match of text.matchAll(MARKDOWN_LINK)) {
        let target = decodeTarget(match[1]).replace(LOCATION_SUFFIX, '');
        const heading = target.indexOf(HEADING_SEPARATOR);
        if (heading >= 0) {
            target = target.slice(0, heading);
        }
        if (target === '' || SCHEME_OR_DRIVE.test(target)) {
            continue;
        }
        const absolute = posix.normalize(posix.isAbsolute(target) ? target : posix.join(remoteRoot, target));
        const rel = posix.relative(remoteRoot, absolute);
        if (rel !== '' && rel.split(posix.sep)[0] !== PARENT_DIR && !posix.isAbsolute(rel)) {
            found.add(absolute);
        }
        if (found.size >= MAX_LINKS_PER_MESSAGE) {
            break;
        }
    }
    return [...found];
}

function decodeTarget(target: string): string {
    try {
        return decodeURIComponent(target);
    } catch {
        return target;
    }
}
