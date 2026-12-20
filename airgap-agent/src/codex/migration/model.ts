/**
 * Codex 대화 기록 이전 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 이전 방식(로컬 CLI + 원격 exec-server)에서 로컬 Codex 홈에 쌓인 옛 Airlock 대화를, 원격에서 실행하는 Codex 의 홈으로 옮기는 데 쓴다.
 * 옛 Airlock 대화는 대화 파일 머리말의 world_state 에 `airlock-<shadow 이름>` 원격 환경이 있어 알아본다.
 * 파일 단위 결과와 진행 상황 같은 공용 타입은 core/migration 에 있다.
 */

import type { MigrationFile } from '../../core/migration/model';
import type { LegacySession } from '../../legacy/model';

/** 대화 파일 머리말을 읽은 결과. */
export interface RolloutHeader {
    /** session_meta 의 대화 ID. */
    threadId: string | undefined;
    /** 첫 world_state 의 옛 Airlock 원격 환경에서 꺼낸 shadow 이름. 옛 Airlock 대화가 아니면 undefined. */
    shadowKey: string | undefined;
    /** 첫 world_state 까지 읽었거나 읽기를 그만뒀다. */
    done: boolean;
}

/** PC 에 남은 옛 Airlock Codex 대화 하나. */
export interface CodexThread {
    threadId: string;
    /** Codex 홈 기준 대화 파일(`sessions/<년>/<월>/<일>/rollout-*.jsonl[.zst]` 또는 `archived_sessions/...`). */
    file: MigrationFile;
    /** 사용자가 붙인 대화 이름. 없으면 undefined. */
    name: string | undefined;
}

/** 원격 폴더 하나(shadow 이름 하나)에서 온 Codex 대화 묶음. */
export interface CodexConversations {
    /** 묶음 ID. 로컬 Codex 홈과 shadow 이름으로 만든다. */
    id: string;
    /** 로컬 Codex 홈의 절대경로. */
    codexHome: string;
    /** 옛 shadow 이름(원격 호스트와 원격 경로의 해시). */
    shadowKey: string;
    /** 옛 세션 정보. 모르면 undefined 이고, 그 원격 폴더를 연 창에서 해시로 알아본다. */
    session: LegacySession | undefined;
    /** 상대경로 순으로 정렬한 대화. */
    threads: CodexThread[];
    totalBytes: number;
    /** 가장 최근에 바뀐 대화 파일의 수정 시각. */
    lastModifiedMs: number;
}

/** 확장 설치 폴더에서 찾은 공식 Codex 확장 하나. */
export interface InstalledCodexExtension {
    /** 확장 설치 폴더 안의 폴더 이름(`openai.chatgpt-<버전>[-<플랫폼>]`). */
    dirName: string;
    extensionPath: string;
    version: string;
}
