/**
 * 자가 점검 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** CLI 가 stream-json 으로 처음 보내는 system/init 메시지 중 점검에 쓰는 부분. */
export interface InitReport {
    /** 세션에서 사용할 수 있는 툴 이름. 내장 툴과 mcp__<서버>__<툴> 이 섞여 있다. */
    tools: string[];
    mcpServers: { name: string; status: string }[];
}

/** 공식 확장 설정 claudeCode.environmentVariables 의 항목. */
export interface EnvironmentVariable {
    name: string;
    value: string;
}

/** wrapper 를 거친 airlock 세션의 점검 결과. */
export interface SessionFindings {
    /** 세션에 남아 있는 로컬 툴. 비어 있어야 한다. */
    leakedLocalTools: string[];
    /** 허용 목록에 없는데 세션에 있는 내장 툴. --tools 가 적용되지 않았다는 뜻이다. */
    unexpectedBuiltinTools: string[];
    /** 세션의 airlock MCP 툴 이름. */
    airlockTools: string[];
    /** airlock MCP 서버 연결 상태. 서버가 init 에 없으면 undefined. */
    airlockStatus: string | undefined;
}

/** 자가 점검 전체 결과. */
export interface SelfCheckResult {
    /** 사용자에게 경고할 문제. 비어 있으면 통과. */
    problems: string[];
    /** 허용·차단 어느 목록에도 없는 새 내장 툴. airlock 세션에서는 꺼져 있다. */
    newBuiltinTools: string[];
}
