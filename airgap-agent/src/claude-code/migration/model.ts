/**
 * Claude Code 대화 기록 이전 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 이전 방식(로컬 CLI + shadow 폴더)에서 로컬에 쌓인 대화 기록을, 원격에서 실행하는 CLI 가 읽는 위치로 옮기는 데 쓴다.
 * 파일 단위 결과와 진행 상황 같은 공용 타입은 core/migration 에 있다.
 */

import type { ClaudeRetention } from 'airgap-agent-common/claude-code';

import type { MigrationFile } from '../../core/migration/model';
import type { LegacySession } from '../../legacy/model';

/** PC 에 남은 옛 대화 기록 폴더 하나. */
export interface LocalConversations {
    /** 로컬 대화 기록 폴더의 절대경로. 묶음의 식별자로도 쓴다. */
    localDir: string;
    /** 옛 shadow 이름(원격 호스트와 원격 경로의 해시). 폴더 이름 끝에서 읽는다. */
    shadowKey: string;
    /** 옛 세션 정보. 옛 확장 저장소가 먼저 지워져 모르면 undefined 이고, 그 원격 폴더를 연 창에서 해시로 알아본다. */
    session: LegacySession | undefined;
    /** 상대경로 순으로 정렬한 파일 목록. */
    files: MigrationFile[];
    /** 대화 수. 폴더 바로 아래의 `<세션 id>.jsonl` 개수다. */
    conversationCount: number;
    totalBytes: number;
    /** 가장 최근에 바뀐 파일의 수정 시각. 파일이 없으면 0. */
    lastModifiedMs: number;
}

/** 이전 대상 원격 위치. 원격 확장이 알려 준 값으로 만든다. */
export interface MigrationTarget {
    /** 원격 대화 기록 폴더의 POSIX 절대경로. */
    remoteDir: string;
    /** 원격 CLI 가 기록할 작업 폴더 경로. 원격에서 실제 경로로 바꾼 프로젝트 경로다. */
    remoteCwd: string;
}

/** 옮길 대화와 원격 CLI 보관 기간을 견준 결과. */
export interface RetentionCheck {
    retention: ClaudeRetention;
    /** 보관 기간보다 오래 쓰지 않아 원격 CLI 가 다음에 시작할 때 지울 대화 수. */
    expired: number;
    /** 옮길 대화 수. */
    total: number;
}
