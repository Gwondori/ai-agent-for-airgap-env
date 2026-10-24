/**
 * Claude Code 설치·초기 설정 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 */

import type { WrapperStems } from '../../setup/model';
import type { EnvironmentVariable } from '../selfcheck/model';

/** Claude Code wrapper 실행 파일 이름(확장자 제외). 기존 사용자의 claudeProcessWrapper 설정과 맞추기 위해 바꾸지 않는다. */
export const WRAPPER_STEM = 'airlock-wrapper';
/** claudeProcessWrapper 설정 판단 기준. */
export const CLAUDE_WRAPPER_STEMS: WrapperStems = { wrapper: WRAPPER_STEM, cli: 'claude' };
/** wrapper 가 실행할 CLI 를 지정하는 환경변수. airlock-claude-code-wrapper 의 CLI_PATH_ENV 와 같다. */
export const CLI_PATH_ENV = 'AIRLOCK_CLI_PATH';
/** wrapper 로그 디렉터리 환경변수. airlock-claude-code-wrapper 의 LOG_DIR_ENV 와 같다. */
export const LOG_DIR_ENV = 'AIRLOCK_LOG_DIR';

/** 환경변수 목록에 없는 이름만 덧붙인다. 사용자가 이미 지정한 값은 바꾸지 않는다. */
export function mergeEnvironmentVariables(existing: readonly EnvironmentVariable[], additions: readonly EnvironmentVariable[]): { variables: EnvironmentVariable[]; changed: boolean } {
    const names = new Set(existing.map((variable) => variable.name));
    const added = additions.filter((variable) => !names.has(variable.name));
    return { variables: [...existing, ...added], changed: added.length > 0 };
}
