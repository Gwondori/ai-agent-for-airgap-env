/**
 * 대화 기록 이전 공용 데이터 타입. Claude Code 와 Codex 이전이 함께 쓴다. vscode API 에 의존하지 않는다.
 */

/** 이전할 파일 하나와, 읽기 직전의 상태. 삭제 직전에 다시 확인해 그사이 바뀐 파일은 지우지 않는다. */
export interface MigrationFile {
    /** 묶음의 기준 폴더에서 본 상대경로. 구분자는 `/` 다. */
    relativePath: string;
    size: number;
    mtimeMs: number;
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

/** 끝난 이전 기록. PC 에 남긴 파일만 있는 묶음을 다시 할 일로 보이지 않게 한다. */
export interface FinishedMigration {
    /** 묶음 ID. Claude Code 는 로컬 대화 기록 폴더 경로다. */
    id: string;
    finishedAt: number;
    /** PC 에 남긴 파일의 상대경로. */
    kept: string[];
}

/** 묶음 하나를 옮길 때의 선택 사항. */
export interface MoveOptions {
    /**
     * 백업 폴더(PC 의 절대경로). 있으면 확인이 끝난 PC 사본을 지우기 전에 이 폴더 아래로 복사해 둔다.
     * 사본은 `<백업 폴더>/<호스트>/<원격 경로>/<claude|codex>/<원래 상대경로>` 에 둔다. 없으면 백업하지 않는다.
     */
    backupRoot?: string;
}

/** 백업 폴더 아래 에이전트별 폴더 이름. */
export type BackupAgent = 'claude' | 'codex';
