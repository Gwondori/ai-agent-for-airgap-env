/**
 * 로컬 확장과 원격 확장 사이의 옛 Airlock 원격 흔적 정리 계약.
 *
 * 옛 원격 확장(airlock-remote)은 원격 홈의 ~/.airlock/codex 아래에 Codex 실행 파일을 버전별로 두고, 확장 호스트마다
 * exec-server 를 띄웠다(run/<확장 호스트 pid>.pid 에 exec-server pid 를 적음). 옛 확장 제거는 로컬 확장이 VS Code 명령으로 하고,
 * 원격 파일과 프로세스 정리만 이 명령들로 원격 확장에 맡긴다. 정리 대상 경로는 원격 확장이 원격 홈으로 정하며 요청으로 받지 않는다.
 * 요청과 응답은 확장 호스트 사이에서 JSON 으로 직렬화되므로 직렬화 가능한 값만 둔다. 이 모듈은 vscode 에 의존하지 않는다.
 */

/** 옛 Airlock 원격 데이터 조사 명령. 요청은 없고 응답은 LegacyRemoteData 다. */
export const LEGACY_REMOTE_DATA_COMMAND = 'airgapAgentRemote.legacyRemoteData';

/** 옛 Airlock 원격 데이터 정리 명령. 요청은 없고 응답은 LegacyRemoteCleanup 이다. */
export const CLEAN_LEGACY_REMOTE_DATA_COMMAND = 'airgapAgentRemote.cleanLegacyRemoteData';

export interface LegacyRemoteData {
    /** 옛 Codex 디렉터리(~/.airlock/codex)의 절대경로. */
    path: string;
    /** 디렉터리가 있다. */
    exists: boolean;
    /** 디렉터리 안 파일 크기의 합(바이트). */
    bytes: number;
    /** 주인(옛 원격 확장이 실행된 확장 호스트)이 살아 있는 exec-server 수. 다른 창이나 PC 에서 옛 Airlock 을 쓰는 중이다. */
    inUse: number;
    /** 주인이 없어진 채 남은 exec-server 수. 정리할 때 멈춘다. */
    orphaned: number;
}

export interface LegacyRemoteCleanup {
    /** 디렉터리를 지웠다. 처음부터 없었으면 true 다. */
    removed: boolean;
    /** 멈춘 exec-server 수. */
    stopped: number;
    /** 지우지 못한 이유. removed 가 false 일 때만 있다. */
    reason?: string;
}
