/**
 * Codex 설치·초기 설정 경계. 로컬 창에서 Codex wrapper 를 배치하고 chatgpt.cliExecutable 이 그 경로를 가리키게 한다.
 *
 * Codex 공식 확장이 설치되어 있을 때만 설정한다. VS Code 는 등록되지 않은 설정 키를 쓰지 못하게 한다.
 * 확장이 나중에 설치되면 확장 목록 변경 때 다시 실행된다. 여러 번 실행해도 결과가 같다.
 */

import * as path from 'node:path';

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { deployBundledWrapper } from '../../setup/controller';
import type { WrapperSetting } from '../../setup/model';
import { decideWrapperSetting } from '../../setup/service';
import { storageRootOverride } from '../../shadow/adapter';
import { CODEX_EXTENSION_ID } from '../session/service';
import * as adapter from './adapter';
import { CODEX_WRAPPER_STEM, CODEX_WRAPPER_STEMS, mergeWrapperConfig, withExtensionsDir, wrapperConfigFileName } from './service';

const LOGS_DIR = 'logs';
const WINDOWS_PLATFORM = 'win32';
const REPLACE_ACTION = 'Replace';
const KEEP_ACTION = 'Keep';

/** chatgpt.cliExecutable 이 가리키는 wrapper. 원격 창에서 새 wrapper 로 바꿀 때 쓴다. */
export function codexWrapperSetting(): WrapperSetting {
    return { stem: CODEX_WRAPPER_STEM, current: adapter.userCliExecutableSetting() };
}

/**
 * Codex wrapper 를 배치하고(로컬 창) 공식 확장 설정과 wrapper 설정 파일을 맞춘다. 확장 폴더 기록은 모든 창에서 한다.
 * chatgpt.cliExecutable 이 다른 사용자 wrapper 를 가리키면 바꾸기 전에 묻는다. 바꾸지 않으면 airlock 창에서 Codex 는 원격으로 가지 않는다.
 */
export async function ensureCodexSetup(context: vscode.ExtensionContext): Promise<void> {
    const codex = vscode.extensions.getExtension(CODEX_EXTENSION_ID);
    if (!codex) {
        return;
    }
    const target = await deployBundledWrapper(context, CODEX_WRAPPER_STEM);
    if (target !== undefined) {
        await configureLocalWindow(target);
    }
    await recordExtensionsDir(codex);
}

/**
 * Codex 공식 확장이 이 VS Code 에서 설치된 확장 폴더를 wrapper 설정 파일에 기록한다. 창 종류와 무관하게 실행한다.
 * wrapper 는 공식 확장의 번들 codex CLI 를 확장 폴더에서 찾는데, VS Code 를 --extensions-dir 이나 포터블 모드로 실행하면
 * 확장 폴더가 기본 위치가 아니어서 찾지 못한다 (관측: codex.exe not found → Codex 화면이 계속 로딩).
 * 설정 파일은 chatgpt.cliExecutable 이 가리키는 airlock wrapper 옆에 있다. 이 설정은 application 범위라 원격 창에서도 보인다.
 */
async function recordExtensionsDir(codex: vscode.Extension<unknown>): Promise<void> {
    const wrapper = adapter.userCliExecutableSetting();
    if (wrapper === undefined || path.parse(wrapper).name.toLowerCase() !== CODEX_WRAPPER_STEM) {
        return;
    }
    const configFile = path.join(path.dirname(wrapper), wrapperConfigFileName(CODEX_WRAPPER_STEM));
    const updated = withExtensionsDir(await adapter.readWrapperConfig(configFile), path.dirname(codex.extensionPath), process.platform === WINDOWS_PLATFORM);
    if (updated.changed) {
        await adapter.writeWrapperConfig(configFile, updated.config);
        logger().info(`codex setup: wrapper config ${configFile} extensionsDirs=${JSON.stringify(updated.config.extensionsDirs)}`);
    }
}

/** 로컬 창에서 공식 확장 설정과 wrapper 설정 파일을 맞춘다. target 은 배치한 Codex wrapper 경로다. */
async function configureLocalWindow(target: string): Promise<void> {
    const log = logger();
    const current = adapter.userCliExecutableSetting();
    const decision = decideWrapperSetting(current, target, process.platform === WINDOWS_PLATFORM, CODEX_WRAPPER_STEMS);
    if (decision.action === 'ask') {
        const choice = await vscode.window.showWarningMessage(`Airlock: chatgpt.cliExecutable is set to ${current}. Replace it with the Airlock wrapper? Without it Codex in Airlock windows cannot work on the remote host.`, REPLACE_ACTION, KEEP_ACTION);
        if (choice !== REPLACE_ACTION) {
            log.info(`codex setup: kept the existing cliExecutable ${current}`);
            return;
        }
    }
    // 로그는 wrapper 기본 위치(<로컬 데이터>/airlock/logs)를 쓰고, airlock.storageRoot 를 지정한 경우에만 그 아래로 바꾼다.
    const override = storageRootOverride();
    const migrated = decision.action === 'set' ? decision.migrateCliPath : undefined;
    const configFile = path.join(path.dirname(target), wrapperConfigFileName(CODEX_WRAPPER_STEM));
    const merged = mergeWrapperConfig(await adapter.readWrapperConfig(configFile), migrated, override !== undefined ? path.join(override, LOGS_DIR) : undefined);
    if (merged.changed) {
        await adapter.writeWrapperConfig(configFile, merged.config);
        log.info(`codex setup: wrapper config ${configFile} ${JSON.stringify(merged.config)}`);
    }
    if (decision.action === 'keep') {
        return;
    }
    await adapter.writeUserCliExecutableSetting(target);
    log.info(`codex setup: cliExecutable ${current ?? '<unset>'} -> ${target}${migrated ? `, cliPath=${migrated}` : ''}`);
    void vscode.window.showInformationMessage(`Airlock: Codex now runs through the Airlock wrapper.${migrated ? ` Your Codex CLI (${migrated}) is kept.` : ''} Sessions outside Airlock windows are not changed.`);
}
