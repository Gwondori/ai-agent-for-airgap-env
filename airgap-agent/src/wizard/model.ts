/**
 * 처음 실행 마법사 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 마법사는 새 확장이 실행됐을 때 정리할 일이 남아 있으면 뜬다. 단계는 ① 옛 Airlock 제거 ② 설정 정리(자동)
 * ③ 창 다시 열기 ④ 원격에 Claude Code·Codex 설치(원격 상태를 확인한 뒤) ⑤ 대화 기록(Claude Code·Codex)을 원격으로 옮기기
 * ⑥ 원격 호스트의 옛 Airlock 정리(원격 창에서 남은 흔적이 있을 때만) ⑦ 인터넷 중계(Remote-SSH 창에서만) 순이다.
 * 보이지 않는 단계가 있으면 번호는 앞으로 당겨진다.
 * 웹뷰는 WizardView 를 받아 그리기만 하고, 동작은 WizardRequest 로 요청한다.
 */

import type { RelayInternet } from 'airgap-agent-common/relay';

import type { RemoteFolder } from '../core/remote';
import type { LegacyStatus } from '../legacy/model';
import type { OfficialStatus } from '../official/model';
import type { RelayState, RelayStatus } from '../relay/model';

/** 단계 상태. done: 끝남, action: 사용자가 할 일, waiting: 앞 단계를 기다림, warning: 끝나지 못함, optional: 하지 않아도 되는 일. */
export type StepState = 'done' | 'action' | 'waiting' | 'warning' | 'optional';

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

/** 대화 기록을 남긴 에이전트. */
export type AgentKind = 'claude' | 'codex';

/** ④ 원격 공식 확장 하나. */
export interface OfficialRowView {
    agent: AgentKind;
    name: string;
    /** 원격에서 켜진 버전. 없으면 undefined. */
    version: string | undefined;
    installing: boolean;
    error: string | undefined;
    /** 사용자가 쓰지 않는다고 했다. */
    notUsed: boolean;
    /** 이 창에서 이 원격 호스트로 옮길 대화가 이 확장을 기다린다. */
    chatsWaiting: boolean;
    /** 할 일이다. 원격에 없고, 쓰지 않는다고 하지 않았거나 옮길 대화가 기다린다. */
    needed: boolean;
    /** [Install] 을 둔다. */
    canInstall: boolean;
    /** [Don't Use] 를 둔다. */
    canDecline: boolean;
}

/**
 * ④ 원격에 Claude Code·Codex 설치. 원격 확장이 원격 상태를 알려 준 원격 창에서만 보인다.
 * 원격에 없는 확장은 할 일이다. 쓰지 않는다고 한 확장은 옮길 대화가 기다리지 않는 한 할 일로 보지 않는다.
 */
export interface OfficialStepView {
    state: StepState;
    /** 원격 호스트 이름. 모르면 undefined. */
    host: string | undefined;
    /** ①~③이 끝나지 않아 설치할 수 없다. */
    blocked: boolean;
    items: OfficialRowView[];
}

/**
 * 원격 폴더 하나의 대화 기록에 할 수 있는 동작. 그 폴더의 Claude Code·Codex 대화를 함께 옮긴다.
 * - moveHere: 이 창이 그 원격 폴더다. 바로 옮긴다.
 * - moveOnThisHost: 그 원격 폴더가 이 창과 같은 연결 이름의 호스트에 있다. 폴더를 열지 않고 이 창에서 옮긴다.
 * - moveToThisHost: 이 창이 같은 경로를 다른 연결 이름으로 열었다. 확인을 받고 이 창의 호스트로 옮긴다.
 * - openAndMove: 이 창에서 그 원격 폴더를 열고(창의 폴더가 바뀐다) 이어서 옮긴다. 다른 호스트일 때다.
 */
export type ConversationAction = 'moveHere' | 'moveOnThisHost' | 'moveToThisHost' | 'openAndMove';

/** 대화 기록 묶음 상태. kept: 끝났지만 원격과 내용이 다른 파일을 PC 에 남겼다. */
export type ConversationStatus = 'pending' | 'opening' | 'moving' | 'moved' | 'kept' | 'failed';

/** ⑤ 원격 폴더 하나에 딸린 에이전트 하나의 대화 기록 묶음. */
export interface AgentConversationsView {
    /** 묶음 ID. Claude Code 는 로컬 대화 기록 폴더 경로, Codex 는 로컬 Codex 홈과 shadow 이름으로 만든 값이다. */
    id: string;
    agent: AgentKind;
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
    /** 이 창의 원격 호스트로 옮길 수 있는데 그 호스트에 이 에이전트의 공식 확장이 없다. */
    missingExtension: boolean;
}

/** ⑤ 원격 폴더 하나에서 온 대화 기록. 버튼은 그 폴더의 남은 묶음을 에이전트와 상관없이 차례로 옮긴다. */
export interface ConversationView {
    /** 원격 폴더 ID(옛 shadow 이름). 요청에서 폴더를 가리킨다. */
    id: string;
    /** 원래 원격 호스트 이름. 모르면 undefined. */
    host: string | undefined;
    /** 원래 원격 프로젝트 경로. 모르면 undefined. */
    remotePath: string | undefined;
    /** 에이전트별 묶음. Claude Code 가 먼저다. */
    sources: AgentConversationsView[];
    /** 폴더 전체에 대한 설명(원래 위치를 모를 때). */
    message: string | undefined;
    actions: ConversationAction[];
    /** moveToThisHost 로 옮길 이 창의 호스트 이름. */
    thisHost: string | undefined;
}

/** ⑤ 대화 기록 옮기기. */
export interface ConversationsStepView {
    state: StepState;
    /** ①~③이 끝나지 않아 옮길 수 없다. */
    blocked: boolean;
    items: ConversationView[];
}

/** ⑥ 원격 호스트의 옛 Airlock 정리. 원격 창에서 남은 흔적이 있거나 이 창에서 정리했을 때만 보인다. */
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

/** ⑦ 인터넷 중계에서 할 수 있는 동작. decline 은 이 호스트에서 중계를 쓰지 않기로 하는 것이다. */
export type RelayAction = 'turnOn' | 'turnOff' | 'restart' | 'newPort' | 'editDomains' | 'decline';

/** ⑦ 인터넷 중계. Remote-SSH 창에서만 보인다. */
export interface RelayStepView {
    state: StepState;
    relay: RelayState;
    /** Remote-SSH 호스트 이름. */
    host: string;
    port: number | undefined;
    /** 같은 호스트의 다른 창이 요청을 받는다. */
    standby: boolean;
    /** 원격이 인터넷에 닿는 방식(꺼져 있을 때 확인한 결과). */
    internet: RelayInternet;
    message: string | undefined;
    busy: boolean;
    /** 할 일로 본다(원격 서버를 다시 시작해야 함, 포트 충돌, 꺼져 있는데 원격이 인터넷에 닿지 않음). */
    pending: boolean;
    actions: RelayAction[];
    /** 늘 중계하는 도메인. */
    builtInDomains: string[];
    /** 사용자가 더한 도메인. */
    addedDomains: string[];
    /** 중계하는 동안 목록 밖이라 닿지 못한 도메인. relayable 이면 [Relay] 로 사용자 목록에 더할 수 있다. */
    blocked: { domain: string; relayable: boolean }[];
}

/** 웹뷰가 그리는 전체 화면. */
export interface WizardView {
    legacy: LegacyStepView;
    settings: SettingsStepView;
    reload: ReloadStepView;
    /** 원격 상태를 아직 모르면 undefined. */
    official: OfficialStepView | undefined;
    conversations: ConversationsStepView;
    /** 원격 창이 아니거나 원격 호스트에 남은 것이 없으면 undefined. */
    remoteLegacy: RemoteLegacyStepView | undefined;
    /** Remote-SSH 창이 아니면 undefined. */
    relay: RelayStepView | undefined;
    /** 할 일이 남지 않았다. */
    complete: boolean;
}

/** 웹뷰가 보내는 요청. */
export type WizardRequest =
    | { type: 'ready' }
    | { type: 'removeLegacy' }
    | { type: 'reload' }
    | { type: 'installOfficial'; agent: AgentKind }
    | { type: 'declineOfficial'; agent: AgentKind }
    | { type: 'move'; id: string; action: ConversationAction }
    | { type: 'cleanRemote' }
    | { type: 'relay'; action: RelayAction }
    | { type: 'relayDomain'; domain: string }
    | { type: 'showLog' }
    | { type: 'close' };

/** 이 창에서 진행한 대화 기록 이전 상태. 옮긴 뒤 PC 에서 폴더가 사라져도 결과를 보여 주도록 들고 있는다. */
export interface ConversationRun {
    status: Exclude<ConversationStatus, 'pending'>;
    percent?: number;
    message?: string;
}

/** 마법사 화면을 만드는 데 쓰는 대화 기록 묶음(에이전트 하나, 원격 폴더 하나). */
export interface ConversationInput {
    id: string;
    agent: AgentKind;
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
    official: OfficialStatus;
    relay: RelayStatus;
}

/** 다른 창에서 옮기려고 원격 폴더를 열 때 남기는 요청. 그 폴더를 연 창이 그 폴더의 대화를 이어서 옮긴다. */
export interface PendingMove {
    /** 원격 폴더 ID(옛 shadow 이름). */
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
