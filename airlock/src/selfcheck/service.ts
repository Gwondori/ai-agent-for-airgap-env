/**
 * 자가 점검 로직. 순수 함수로만 구성하여 vscode 와 프로세스 없이 테스트한다.
 *
 * 점검은 CLI 의 오프라인 init 확인을 사용한다. API 주소를 닫힌 루프백 포트로 지정한 뒤 사용자 메시지 한 줄을 넣으면,
 * 요청이 기기 밖으로 나가지 않은 채 첫 system/init 메시지에서 실제 툴 목록과 MCP 서버 상태를 볼 수 있다.
 */

import type { EnvironmentVariable, InitReport, SelfCheckResult, SessionFindings } from './model';

/** CLI 를 stream-json 세션으로 실행하는 인자. wrapper 가 세션으로 판별하며, 점검 대화는 디스크에 저장되지 않는다. */
export const PROBE_ARGS: readonly string[] = ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];
/** API 주소 환경변수. 점검 중에는 닫힌 루프백 포트를 가리킨다. */
export const BASE_URL_ENV = 'ANTHROPIC_BASE_URL';
/** CLI 가 init 을 보낼 때까지 기다리는 최대 시간. */
export const PROBE_TIMEOUT_MS = 60_000;

const MCP_PREFIX = 'mcp__';
const AIRLOCK_TOOL_PREFIX = 'mcp__airlock__';
const AIRLOCK_SERVER_NAME = 'airlock';
const CONNECTED_STATUS = 'connected';
const PROBE_MESSAGE = 'Airlock self-check. Reply with OK.';
const KEY_SEPARATOR = '|';

/** 점검용 사용자 메시지 한 줄 (stream-json 입력). */
export function probeInputLine(): string {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: PROBE_MESSAGE } })}\n`;
}

/** stream-json 출력 한 줄이 system/init 이면 점검에 필요한 부분을 꺼낸다. */
export function parseInitLine(line: string): InitReport | undefined {
    let message: unknown;
    try {
        message = JSON.parse(line);
    } catch {
        return undefined;
    }
    if (typeof message !== 'object' || message === null) {
        return undefined;
    }
    const init = message as { type?: unknown; subtype?: unknown; tools?: unknown; mcp_servers?: unknown };
    if (init.type !== 'system' || init.subtype !== 'init' || !Array.isArray(init.tools)) {
        return undefined;
    }
    const tools = init.tools.filter((tool): tool is string => typeof tool === 'string');
    const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers : [];
    const mcpServers = servers
        .filter((server): server is { name: string; status: string } => typeof server?.name === 'string' && typeof server?.status === 'string')
        .map((server) => ({ name: server.name, status: server.status }));
    return { tools, mcpServers };
}

/** 점검 프로세스 환경변수를 만든다. 공식 확장 설정의 환경변수를 적용하고 API 주소를 닫힌 포트로 바꾼다. */
export function buildProbeEnv(base: NodeJS.ProcessEnv, extra: readonly EnvironmentVariable[], closedBaseUrl: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...base };
    for (const variable of extra) {
        env[variable.name] = variable.value;
    }
    env[BASE_URL_ENV] = closedBaseUrl;
    return env;
}

/** claudeCode.environmentVariables 설정 값에서 올바른 항목만 꺼낸다. */
export function parseEnvironmentVariables(value: unknown): EnvironmentVariable[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is EnvironmentVariable => typeof item?.name === 'string' && item.name !== '' && typeof item?.value === 'string');
}

function isBuiltin(tool: string): boolean {
    return !tool.startsWith(MCP_PREFIX);
}

/** wrapper 를 거친 airlock 세션의 툴 목록을 정책과 비교한다. */
export function evaluateSession(report: InitReport, allowlist: readonly string[], localTools: readonly string[]): SessionFindings {
    return {
        leakedLocalTools: report.tools.filter((tool) => localTools.includes(tool)),
        unexpectedBuiltinTools: report.tools.filter((tool) => isBuiltin(tool) && !allowlist.includes(tool) && !localTools.includes(tool)),
        airlockTools: report.tools.filter((tool) => tool.startsWith(AIRLOCK_TOOL_PREFIX)),
        airlockStatus: report.mcpServers.find((server) => server.name === AIRLOCK_SERVER_NAME)?.status,
    };
}

/** 제한 없이 실행한 CLI 의 내장 툴 중 허용·차단 어느 목록에도 없는 툴을 찾는다. */
export function findNewBuiltinTools(report: InitReport, allowlist: readonly string[], localTools: readonly string[]): string[] {
    return report.tools.filter((tool) => isBuiltin(tool) && !allowlist.includes(tool) && !localTools.includes(tool));
}

/**
 * wrapper 없이 shadow 에서 실행한 CLI 를 점검한다. 공식 확장이 wrapper 를 건너뛴 경우에 대비한 shadow 프로젝트 설정이 대상이다.
 * 로컬 툴은 거부 규칙으로 막혀야 하고, airlock MCP 서버는 프로젝트 MCP 설정으로 연결되어야 한다.
 */
export function unwrappedProblems(report: InitReport, localTools: readonly string[]): string[] {
    const problems: string[] = [];
    const leaked = report.tools.filter((tool) => localTools.includes(tool));
    if (leaked.length > 0) {
        problems.push(`local tools are not blocked by the shadow project settings when the wrapper is bypassed: ${leaked.join(', ')}`);
    }
    const status = report.mcpServers.find((server) => server.name === AIRLOCK_SERVER_NAME)?.status;
    if (status !== CONNECTED_STATUS) {
        problems.push(`the Airlock MCP server is ${status ?? 'missing'} when the wrapper is bypassed (shadow .mcp.json may be ignored)`);
    }
    return problems;
}

/** 세션 점검 결과를 사용자에게 보여줄 문제 목록으로 바꾼다. */
export function sessionProblems(findings: SessionFindings): string[] {
    const problems: string[] = [];
    if (findings.leakedLocalTools.length > 0) {
        problems.push(`local tools are available in Airlock sessions: ${findings.leakedLocalTools.join(', ')}`);
    }
    if (findings.unexpectedBuiltinTools.length > 0) {
        problems.push(`the built-in tool allowlist (--tools) is not applied: ${findings.unexpectedBuiltinTools.join(', ')}`);
    }
    if (findings.airlockStatus !== CONNECTED_STATUS) {
        problems.push(`the Airlock MCP server is ${findings.airlockStatus ?? 'missing'} in the session (--mcp-config may be ignored)`);
    } else if (findings.airlockTools.length === 0) {
        problems.push('the Airlock MCP server is connected but provides no tools');
    }
    return problems;
}

/** 점검 결과를 합친다. */
export function combineResults(problems: readonly string[], newBuiltinTools: readonly string[]): SelfCheckResult {
    return { problems: [...problems], newBuiltinTools: [...newBuiltinTools] };
}

/**
 * 점검을 다시 해야 하는지 판단하는 키. 공식 확장, 실제 CLI(경로와 파일 상태), airlock 중 하나라도 바뀌면 키가 달라진다.
 * 값이 없는 부분은 빈 문자열로 둔다.
 */
export function selfCheckKey(parts: readonly (string | number | undefined)[]): string {
    return parts.map((part) => (part === undefined ? '' : String(part))).join(KEY_SEPARATOR);
}
