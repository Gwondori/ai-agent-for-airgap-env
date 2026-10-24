/**
 * airlock 과 airlock-remote 사이의 공용 계약. 에이전트(Claude Code, Codex)와 무관한 원격 확장 상태 확인을 둔다.
 *
 * airlock(UI 확장 호스트)이 vscode.commands.executeCommand 로 airlock-remote(원격 확장 호스트)를 호출한다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다.
 * 이 모듈은 vscode 에 의존하지 않는다.
 */

/** airlock-remote 가 등록하는 상태 확인 명령 ID. airlock 이 설치 여부와 버전을 확인해 자동 설치·업데이트한다. */
export const PING_COMMAND = 'airlock-remote.ping';

/** 상태 확인 응답. */
export interface RemotePing {
    /** airlock-remote 확장 버전. */
    version: string;
    /** Claude Code 명령 실행 계약(claude-code/exec) 버전. */
    protocolVersion: number;
    /** Codex 계약(codex) 버전. Codex 를 지원하지 않는 이전 airlock-remote 에는 없다. */
    codexProtocolVersion?: number;
}
