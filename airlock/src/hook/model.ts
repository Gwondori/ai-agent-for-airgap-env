/**
 * CLI 훅 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** HTTP 훅 하나. Claude Code 설정의 hooks 항목 형식과 같다. */
export interface HttpHook {
    type: string;
    url: string;
    headers: Record<string, string>;
    /** 초 단위 시간 제한. */
    timeout: number;
}

/** 이벤트별 훅 목록. matcher 는 툴 이름 정규식이다. */
export type HookSettings = Record<string, { matcher?: string; hooks: HttpHook[] }[]>;

/** CLI 가 훅으로 보내는 요청 본문 중 airlock 이 쓰는 부분. */
export interface HookPayload {
    hook_event_name?: string;
    permission_mode?: string;
    tool_name?: string;
    tool_input?: Record<string, unknown>;
    last_assistant_message?: string;
}
