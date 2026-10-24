/**
 * Claude Code 설치·초기 설정 경계. 로컬 창에서 Claude Code wrapper 를 배치하고 claudeCode.claudeProcessWrapper 가 그 경로를 가리키게 한다.
 *
 * 사용자 설정은 로컬 창에서만 쓴다. 원격 창에서 machine 범위 설정을 쓰면 원격 설정으로 기록될 수 있고,
 * 창의 설정 다시 읽기로 wrapper 설정이 가려지기 때문이다.
 */

import * as path from 'node:path';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { deployBundledWrapper } from '../../setup/controller';
import type { WrapperSetting } from '../../setup/model';
import { decideWrapperSetting } from '../../setup/service';
import { storageRootOverride } from '../../shadow/adapter';
import * as adapter from './adapter';
import { CLAUDE_WRAPPER_STEMS, CLI_PATH_ENV, LOG_DIR_ENV, mergeEnvironmentVariables, WRAPPER_STEM } from './service';

const LOGS_DIR = 'logs';
const WINDOWS_PLATFORM = 'win32';
const REPLACE_ACTION = 'Replace';
const KEEP_ACTION = 'Keep';

/** claudeCode.claudeProcessWrapper 가 가리키는 wrapper. 원격 창에서 새 wrapper 로 바꿀 때 쓴다. */
export function claudeCodeWrapperSetting(): WrapperSetting {
    return { stem: WRAPPER_STEM, current: adapter.userWrapperSetting() };
}

/**
 * 로컬 창에서 wrapper 를 배치하고 공식 확장 설정을 맞춘다.
 * 다른 사용자 wrapper 가 지정되어 있으면 바꾸기 전에 묻는다. 바꾸지 않아도 airlock 은 shadow 설정으로 로컬 툴을 막고 원격 툴을 제공한다.
 */
export async function ensureClaudeCodeSetup(context: vscode.ExtensionContext): Promise<void> {
    const log = logger();
    const target = await deployBundledWrapper(context, WRAPPER_STEM);
    if (target === undefined) {
        return;
    }
    const override = storageRootOverride();
    const current = adapter.userWrapperSetting();
    const decision = decideWrapperSetting(current, target, process.platform === WINDOWS_PLATFORM, CLAUDE_WRAPPER_STEMS);
    if (decision.action === 'keep') {
        return;
    }
    if (decision.action === 'ask') {
        const choice = await vscode.window.showWarningMessage(`Airlock: claudeCode.claudeProcessWrapper is set to ${current}. Replace it with the Airlock wrapper? Without it Airlock still blocks local tools and provides remote tools, but cannot filter new built-in tools.`, REPLACE_ACTION, KEEP_ACTION);
        if (choice !== REPLACE_ACTION) {
            log.info(`setup: kept the existing wrapper ${current}`);
            return;
        }
    }
    // 로그는 wrapper 기본 위치(<로컬 데이터>/airlock/logs)를 쓰고, airlock.storageRoot 를 지정한 경우에만 그 아래로 바꾼다.
    const additions = override !== undefined ? [{ name: LOG_DIR_ENV, value: path.join(override, LOGS_DIR) }] : [];
    const migrated = decision.action === 'set' ? decision.migrateCliPath : undefined;
    if (migrated) {
        additions.push({ name: CLI_PATH_ENV, value: migrated });
    }
    const merged = mergeEnvironmentVariables(adapter.userEnvironmentSetting(), additions);
    if (merged.changed) {
        await adapter.writeUserEnvironmentSetting(merged.variables);
    }
    await adapter.writeUserWrapperSetting(target);
    log.info(`setup: claudeProcessWrapper ${current ?? '<unset>'} -> ${target}${migrated ? `, ${CLI_PATH_ENV}=${migrated}` : ''}`);
    void vscode.window.showInformationMessage(`Airlock: Claude Code now runs through the Airlock wrapper.${migrated ? ` Your Claude CLI (${migrated}) is kept via ${CLI_PATH_ENV}.` : ''} Sessions outside Airlock windows are not changed.`);
}
