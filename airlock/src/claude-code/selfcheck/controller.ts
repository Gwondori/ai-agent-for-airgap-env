/**
 * 자가 점검 경계. 공식 확장·CLI·airlock 이 바뀐 뒤 airlock 정책이 실제 세션에 적용되는지 확인하고 결과를 알린다.
 *
 * 1. wrapper 를 공식 확장과 같은 방식으로 shadow 에서 실행해 로컬 툴이 없고 airlock MCP 툴이 있는지 확인한다.
 * 2. 실제 세션이 쓰는 CLI 를 wrapper 없이 shadow 에서 실행해, 거부 규칙으로 로컬 툴이 막히는지 확인하고 허용·차단 어느 목록에도 없는 새 내장 툴을 찾는다.
 * 두 점검 모두 API 요청을 보내지 않으며 대화 기록을 남기지 않는다.
 */

import { logger } from 'airlock-common/logger';
import * as vscode from 'vscode';

import { findFreePort } from '../mcp/adapter';
import { LOOPBACK_HOST } from '../mcp/service';
import type { ShadowPlan } from '../../shadow/model';
import { BUILTIN_TOOL_ALLOWLIST, LOCAL_TOOLS } from '../../shadow/service';
import * as adapter from './adapter';
import type { SelfCheckResult } from './model';
import { buildProbeEnv, combineResults, evaluateSession, findNewBuiltinTools, PROBE_ARGS, PROBE_TIMEOUT_MS, selfCheckKey, sessionProblems, unwrappedProblems } from './service';

const SELF_CHECK_KEY_PREFIX = 'airlock.selfCheck.';
const SHOW_LOG_ACTION = 'Show Log';
const RELOAD_ACTION = 'Reload Window';
const RELOAD_COMMAND = 'workbench.action.reloadWindow';
const WRAPPER_MISSING_MESSAGE = 'Airlock: claudeCode.claudeProcessWrapper is no longer visible in this window (VS Code drops machine-scoped user settings in remote windows after the settings file changes). New Claude sessions still get the remote tools and keep local tools blocked, but new built-in tools are not filtered. Reload the window to restore the wrapper.';

/** 점검 대상 정보. */
export interface SelfCheckTarget {
    plan: ShadowPlan;
    shadowPath: string;
    markerUri: vscode.Uri;
    claudeExtensionId: string;
}

/** 점검을 실행한 결과. completed 가 false 면 점검 프로세스를 실행하지 못한 것이므로 다음에 다시 점검한다. */
interface SelfCheckRun {
    result: SelfCheckResult;
    completed: boolean;
}

async function check(target: SelfCheckTarget, wrapper: string | undefined, claude: vscode.Extension<unknown> | undefined, cliPath: string | undefined): Promise<SelfCheckRun> {
    const log = logger();
    const problems: string[] = [];
    let newBuiltinTools: string[] = [];
    let completed = true;
    if (!claude) {
        problems.push('the official Claude Code extension is not running locally in this window');
        return { result: combineResults(problems, newBuiltinTools), completed };
    }
    // 빈 포트를 받아 바로 닫았으므로 이 주소로의 API 요청은 즉시 거부된다.
    const env = buildProbeEnv(process.env, adapter.environmentSetting(), `http://${LOOPBACK_HOST}:${await findFreePort()}`);
    if (!wrapper) {
        problems.push('claudeCode.claudeProcessWrapper is not visible in this window, so the built-in tool allowlist is not applied (known local tools stay blocked by the shadow settings)');
    } else {
        const session = await adapter.runInitProbe(wrapper, [adapter.bundledCliPath(claude.extensionPath), ...PROBE_ARGS], target.shadowPath, env, PROBE_TIMEOUT_MS);
        if (typeof session === 'string') {
            problems.push(`an Airlock session could not be started through the wrapper (${session})`);
            completed = false;
        } else {
            log.info(`self-check session tools=${session.tools.length} mcp=${JSON.stringify(session.mcpServers)}`);
            problems.push(...sessionProblems(evaluateSession(session, BUILTIN_TOOL_ALLOWLIST, LOCAL_TOOLS)));
        }
    }
    if (cliPath) {
        const catalog = await adapter.runInitProbe(cliPath, [...PROBE_ARGS], target.shadowPath, env, PROBE_TIMEOUT_MS);
        if (typeof catalog === 'string') {
            log.warn(`self-check could not list built-in tools: ${catalog}`);
            completed = false;
        } else {
            // shadow 의 거부 규칙 때문에 알려진 로컬 툴은 빠지고, 어느 목록에도 없는 새 툴만 남는다.
            problems.push(...unwrappedProblems(catalog, LOCAL_TOOLS));
            newBuiltinTools = findNewBuiltinTools(catalog, BUILTIN_TOOL_ALLOWLIST, LOCAL_TOOLS);
        }
    }
    return { result: combineResults(problems, newBuiltinTools), completed };
}

function report(result: SelfCheckResult, manual: boolean): void {
    const log = logger();
    if (result.problems.length > 0) {
        log.warn(`self-check problems: ${result.problems.join('; ')}`);
        void vscode.window.showWarningMessage(`Airlock self-check: ${result.problems.join('; ')}.`, SHOW_LOG_ACTION).then((choice) => {
            if (choice === SHOW_LOG_ACTION) {
                log.show();
            }
        });
    }
    if (result.newBuiltinTools.length > 0) {
        log.info(`self-check new built-in tools: ${result.newBuiltinTools.join(', ')}`);
        void vscode.window.showInformationMessage(`Airlock: Claude Code has new built-in tools that Airlock does not know (${result.newBuiltinTools.join(', ')}). They stay disabled in Airlock sessions until Airlock is updated.`);
    }
    if (result.problems.length === 0 && result.newBuiltinTools.length === 0) {
        log.info('self-check passed');
        if (manual) {
            void vscode.window.showInformationMessage('Airlock self-check passed.');
        }
    }
}

/**
 * wrapper 설정이 사라지면 경고한다.
 * 원격 창에서는 설정 UI 로 아무 사용자 설정이나 바꾸면 machine 범위인 claudeProcessWrapper 가 보이지 않게 되고,
 * 그 뒤 공식 확장은 wrapper 없이 번들 CLI 를 실행한다 (VS Code 1.142.0, 공식 확장 v2.1.301 확인). 창을 다시 로드하면 돌아온다.
 * 저장된 값은 그대로라 이 설정에 대한 변경 이벤트가 오지 않으므로, 모든 설정 변경 때 보이는지 다시 확인한다.
 */
export function watchWrapperSetting(): vscode.Disposable {
    let visible = adapter.wrapperSetting() !== undefined;
    return vscode.workspace.onDidChangeConfiguration(() => {
        const wasVisible = visible;
        visible = adapter.wrapperSetting() !== undefined;
        if (!wasVisible || visible) {
            return;
        }
        logger().warn('claudeCode.claudeProcessWrapper disappeared from the window configuration');
        void vscode.window.showWarningMessage(WRAPPER_MISSING_MESSAGE, RELOAD_ACTION).then((choice) => {
            if (choice === RELOAD_ACTION) {
                void vscode.commands.executeCommand(RELOAD_COMMAND);
            }
        });
    });
}

/**
 * 자가 점검을 실행한다. manual 이 아니면 공식 확장, 실제 CLI, wrapper, airlock 중 하나라도 바뀌었을 때만 실행한다.
 * 실제 CLI 는 wrapper 가 남긴 세션 표시 파일에서 읽고, 없으면 공식 확장의 번들 CLI 를 쓴다.
 */
export async function runSelfCheck(context: vscode.ExtensionContext, target: SelfCheckTarget, manual: boolean): Promise<void> {
    const log = logger();
    const claude = vscode.extensions.getExtension(target.claudeExtensionId);
    const wrapper = adapter.wrapperSetting();
    const cliPath = (await adapter.markerCliPath(target.markerUri)) ?? (claude ? adapter.bundledCliPath(claude.extensionPath) : undefined);
    const key = selfCheckKey([
        claude?.packageJSON.version,
        cliPath,
        cliPath ? await adapter.fileFingerprint(cliPath) : undefined,
        wrapper,
        wrapper ? await adapter.fileFingerprint(wrapper) : undefined,
        context.extension.packageJSON.version,
    ]);
    const stateKey = `${SELF_CHECK_KEY_PREFIX}${target.plan.dirName}`;
    if (!manual && context.globalState.get<string>(stateKey) === key) {
        log.info('self-check skipped: nothing changed since the last check');
        return;
    }
    log.info(`self-check started claude=${claude?.packageJSON.version ?? '<none>'} cli=${cliPath ?? '<none>'} wrapper=${wrapper ?? '<none>'}`);
    const started = Date.now();
    const run = await check(target, wrapper, claude, cliPath);
    log.info(`self-check finished in ${Date.now() - started}ms completed=${run.completed}`);
    if (run.completed) {
        await context.globalState.update(stateKey, key);
    }
    report(run.result, manual);
}
