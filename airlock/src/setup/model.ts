/**
 * 설치·초기 설정 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/**
 * claudeProcessWrapper 설정에 대해 할 일.
 * set 은 airlock wrapper 로 지정하며, migrateCliPath 가 있으면 그 CLI 를 AIRLOCK_CLI_PATH 로 옮긴다.
 * ask 는 사용자가 지정한 다른 wrapper 가 있어 덮어쓰기 전에 묻는다.
 */
export type WrapperDecision = { action: 'keep' } | { action: 'set'; migrateCliPath?: string } | { action: 'ask' };

/** airlock.vsix 에 함께 들어 있는 airlock-remote 정보. 패키징 스크립트가 기록한다. */
export interface BundledRemote {
    version: string;
}
