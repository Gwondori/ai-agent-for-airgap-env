/**
 * Claude Code 세션 파일 데이터 타입. vscode API 에 의존하지 않는다.
 */

/**
 * shadow 디렉터리 옆에 기록하는 세션 메타데이터. airlock-wrapper(airlock-claude-code-wrapper)가 읽어 세션 인자를 보정한다.
 * 필드 이름과 의미는 airlock-claude-code-wrapper 의 SessionMetadata 와 일치해야 한다.
 */
export interface SessionMetadata {
    version: number;
    /** shadow 디렉터리 경로. wrapper 가 cwd 와 같은지 확인한다. */
    shadowPath: string;
    remoteAuthority: string;
    remotePath: string;
    /** wrapper 가 제거할 --add-dir 값. 공식 확장이 넘기는 원격 폴더 fsPath 와 같은 문자열이다. */
    dropAddDirs: string[];
    disallowedTools: string[];
    /** wrapper 가 --tools 로 넘길 내장 툴 허용 목록. 목록에 없는 내장 툴은 세션에서 제공되지 않는다. MCP 툴은 영향받지 않는다. */
    builtinTools?: string[];
    /** wrapper 가 --mcp-config 로 넘길 MCP 설정 파일 경로. 토큰이 인자에 남지 않도록 파일로 전달한다. */
    mcpConfigPath: string;
    /**
     * --append-system-prompt 로 덧붙일 문장. 공식 확장(SDK)은 시스템 프롬프트를 initialize 메시지로 보내므로
     * 이 플래그는 적용되지 않는다. airlock 은 대신 shadow 의 CLAUDE.md 로 안내하며 이 값은 비워 둔다.
     */
    appendSystemPrompt?: string;
}
