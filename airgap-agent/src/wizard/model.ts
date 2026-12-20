/**
 * 처음 실행 마법사 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 마법사는 새 확장이 실행됐을 때 정리할 일이 남아 있으면 뜬다. 단계는 ① 옛 Airlock 제거 ② 설정 정리(자동)
 * ③ 창 다시 열기 ④ 대화 기록을 원격으로 옮기기 ⑤ 원격 호스트의 옛 Airlock 정리(원격 창에서 남은 흔적이 있을 때만) 순이다.
 * 웹뷰는 WizardView 를 받아 그리기만 하고, 동작은 WizardRequest 로 요청한다.
 */

import type { RemoteFolder } from '../core/remote';
import type { LegacyStatus } from '../legacy/model';

/** 단계 상태. done: 끝남, action: 사용자가 할 일, waiting: 앞 단계를 기다림, warning: 끝나지 못함. */
export type StepState = 'done' | 'action' | 'waiting' | 'warning';

/** ① 옛 Airlock 제거. */
export interface LegacyStepView {
    state: StepState;
    /** 설치된 옛 확장(`<ID> <버전>`). */
    extensions: string[];
    /** 제거하지 못한 옛 확장 ID. */
    removeFailed: string[];
    /** 다른 창·프로필의 옛 확장이 설정을 다시 바꿨다. */
    otherWindows: boolean;
}

/** ② 설정 정리. */
export interface SettingsStepView {
    state: StepState;
    cleaned: string[];
    failed: string[];
    previousCliPaths: string[];
}

/** ③ 창 다시 열기. */
export interface ReloadStepView {
    state: StepState;
    /** 이 창이 옛 Airlock 워크스페이스면 다시 열 원격 폴더 이름(`호스트:경로`). 그냥 다시 로드하면 되면 undefined. */
    reopenFolder: string | undefined;
}

/**
 * 대화 기록 묶음에 할 수 있는 동작.
 * - moveHere: 이 창이 그 원격 폴더다. 바로 옮긴다.
 * - moveToThisHost: 이 창이 같은 경로를 다른 연결 이름으로 열었다. 확인을 받고 이 창의 호스트로 옮긴다.
 * - openAndMove: 그 원격 폴더를 새 창으로 열고 그 창에서 옮긴다.
 */
export type ConversationAction = 'moveHere' | 'moveToThisHost' | 'openAndMove';

/** 대화 기록 묶음 상태. kept: 끝났지만 원격과 내용이 다른 파일을 PC 에 남겼다. */
export type ConversationStatus = 'pending' | 'opening' | 'moving' | 'moved' | 'kept' | 'failed';

/** ④ 대화 기록 묶음 하나. */
export interface ConversationView {
    /** 로컬 대화 기록 폴더 경로. 요청에서 묶음을 가리킨다. */
    id: string;
    /** 원래 원격 호스트 이름. 모르면 undefined. */
    host: string | undefined;
    /** 원래 원격 프로젝트 경로. 모르면 undefined. */
    remotePath: string | undefined;
    chats: number;
    /** 사람이 읽는 크기(예: `48.2 MB`). */
    size: string;
    /** 마지막으로 바뀐 날짜(YYYY-MM-DD). */
    lastUsed: string;
    status: ConversationStatus;
    /** 옮기는 중일 때 진행률(0~100). */
    percent: number | undefined;
    /** 결과나 오류 설명. */
    message: string | undefined;
    actions: ConversationAction[];
    /** moveToThisHost 로 옮길 이 창의 호스트 이름. */
    thisHost: string | undefined;
}

/** ④ 대화 기록 옮기기. */
export interface ConversationsStepView {
    state: StepState;
    /** ①~③이 끝나지 않아 옮길 수 없다. */
    blocked: boolean;
    items: ConversationView[];
}

/** ⑤ 원격 호스트의 옛 Airlock 정리. 원격 창에서 남은 흔적이 있거나 이 창에서 정리했을 때만 보인다. */
export interface RemoteLegacyStepView {
    state: StepState;
    host: string;
    /** 남은 옛 원격 확장(`<ID> <버전>`). */
    extensions: string[];
    /** 남은 옛 Codex 디렉터리 경로. 없으면 undefined. */
    dataPath: string | undefined;
    /** 옛 Codex 디렉터리의 사람이 읽는 크기. */
    dataSize: string | undefined;
    /** 정리할 때 멈출, 주인 없이 남은 옛 Codex 서버 수. */
    orphaned: number;
    /** 다른 창이나 PC 가 옛 Airlock 을 쓰는 중이다. */
    inUse: boolean;
    /** 정리하는 중이다. */
    busy: boolean;
    /** 오류 설명. */
    message: string | undefined;
}

/** 웹뷰가 그리는 전체 화면. */
export interface WizardView {
    legacy: LegacyStepView;
    settings: SettingsStepView;
    reload: ReloadStepView;
    conversations: ConversationsStepView;
    /** 원격 창이 아니거나 원격 호스트에 남은 것이 없으면 undefined. */
    remoteLegacy: RemoteLegacyStepView | undefined;
    /** 할 일이 남지 않았다. */
    complete: boolean;
}

/** 웹뷰가 보내는 요청. */
export type WizardRequest =
    | { type: 'ready' }
    | { type: 'removeLegacy' }
    | { type: 'reload' }
    | { type: 'move'; id: string; action: ConversationAction }
    | { type: 'cleanRemote' }
    | { type: 'showLog' }
    | { type: 'close' };

/** 이 창에서 진행한 대화 기록 이전 상태. 옮긴 뒤 PC 에서 폴더가 사라져도 결과를 보여 주도록 들고 있는다. */
export interface ConversationRun {
    status: Exclude<ConversationStatus, 'pending'>;
    percent?: number;
    message?: string;
}

/** 마법사 화면을 만드는 데 쓰는 대화 기록 묶음. */
export interface ConversationInput {
    id: string;
    /** 옛 shadow 이름(원격 호스트·경로 해시). */
    shadowKey: string;
    /** 원래 원격 폴더. 옛 세션 정보가 없으면 undefined. */
    origin: RemoteFolder | undefined;
    chats: number;
    bytes: number;
    lastModifiedMs: number;
    settled: boolean;
    run: ConversationRun | undefined;
}

/** 마법사 화면 입력. */
export interface WizardInput {
    legacy: LegacyStatus;
    /** 이 창이 옛 Airlock 워크스페이스면 그 원격 폴더. */
    legacyWorkspace: RemoteFolder | undefined;
    /** 이 창이 연 원격 폴더들. */
    remoteFolders: RemoteFolder[];
    conversations: ConversationInput[];
}

/** 다른 창에서 옮기려고 원격 폴더를 열 때 남기는 요청. 그 폴더를 연 창이 이어서 옮긴다. */
export interface PendingMove {
    /** 로컬 대화 기록 폴더 경로. */
    id: string;
    folder: RemoteFolder;
    requestedAt: number;
}

/** 상태 표시줄 항목. */
export interface StatusSummary {
    text: string;
    tooltip: string;
    warning: boolean;
}
