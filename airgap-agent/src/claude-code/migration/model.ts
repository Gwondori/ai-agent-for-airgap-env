/**
 * Claude Code 대화 기록 이전 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 이전 방식(로컬 CLI + shadow 폴더)에서 로컬에 쌓인 대화 기록을, 원격에서 실행하는 CLI 가 읽는 위치로 옮기는 데 쓴다.
 */

import type { LegacySession } from '../../legacy/model';

/** 이전할 파일 하나와, 읽기 직전의 상태. 삭제 직전에 다시 확인해 그사이 바뀐 파일은 지우지 않는다. */
export interface MigrationFile {
    /** 대화 기록 폴더 기준 상대경로. 구분자는 `/` 다. */
    relativePath: string;
    size: number;
    mtimeMs: number;
}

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

/**
 * 파일 하나의 이전 결과.
 * - moved: 올리고 다시 읽어 같음을 확인했다.
 * - present: 원격에 같은 내용이 이미 있다(앞선 이전이 중간에 멈춘 경우).
 * - conflict: 원격에 다른 내용의 같은 파일이 있다. 덮어쓰지 않고 PC 에 남긴다.
 * - changed: 읽은 뒤 PC 의 파일이 바뀌었다. 지우지 않고 PC 에 남긴다.
 * - failed: 올리거나 확인하지 못했다. 지우지 않는다.
 */
export type FileOutcome = 'moved' | 'present' | 'conflict' | 'changed' | 'failed';

/** 이전 결과 요약. */
export interface MigrationResult {
    /** 원격으로 옮기고 PC 에서 지운 파일 수(present 포함). */
    moved: number;
    /** 원격과 내용이 달라 PC 에 남긴 파일(conflict, changed). */
    kept: string[];
    /** 실패한 파일. 다시 시도하면 이어서 옮긴다. */
    failed: string[];
}

/** 이전 진행 상황. */
export interface MigrationProgress {
    doneBytes: number;
    totalBytes: number;
}

/** 끝난 이전 기록. PC 에 남긴 파일만 있는 폴더를 다시 할 일로 보이지 않게 한다. */
export interface FinishedMigration {
    localDir: string;
    finishedAt: number;
    /** PC 에 남긴 파일의 상대경로. */
    kept: string[];
}
