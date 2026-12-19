/**
 * 전환 전 방식(옛 Airlock 확장) 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 *
 * 옛 Airlock 은 공식 확장을 로컬에서 실행하고 파일·명령만 원격으로 보냈다. 이 확장은 공식 확장을 원격에서 실행하므로
 * 옛 Airlock 이 남긴 확장·설정·파일·대화 기록을 찾아 정리하거나 옮겨야 한다.
 */

/** 확장 목록에서 확인에 쓰는 부분. vscode.Extension 과 같은 모양이다. */
export interface ExtensionEntry {
    id: string;
    packageJSON: { name?: unknown; version?: unknown; contributes?: unknown };
}

/** 설치된 옛 Airlock 확장 하나. */
export interface LegacyExtension {
    id: string;
    version: string;
}

/** claudeCode.environmentVariables 항목. */
export interface EnvironmentVariable {
    name: string;
    value: string;
}

/** 옛 Airlock 이 바꿨을 수 있는 공식 확장 사용자 설정의 현재 값. */
export interface AgentSettings {
    /** claudeCode.claudeProcessWrapper. */
    claudeWrapper: string | undefined;
    /** claudeCode.environmentVariables. */
    claudeEnvironment: EnvironmentVariable[];
    /** chatgpt.cliExecutable. */
    codexExecutable: string | undefined;
}

/** 설정 정리 계획. */
export interface SettingsCleanup {
    /** claudeCode.claudeProcessWrapper 를 지운다. */
    clearClaudeWrapper: boolean;
    /** 옛 wrapper 전용 항목을 뺀 claudeCode.environmentVariables. 바꿀 것이 없으면 undefined. */
    claudeEnvironment: EnvironmentVariable[] | undefined;
    /** chatgpt.cliExecutable 을 지운다. */
    clearCodexExecutable: boolean;
    /**
     * 옛 Airlock 이 wrapper 뒤로 옮겨 두었던 사용자 CLI 경로. 되돌리지 않고 알리기만 한다.
     * 이 설정들의 로컬 경로는 원격 창에도 전달되어, 원격에서 실행되는 공식 확장이 그 경로를 찾지 못해 시작에 실패한다.
     */
    previousCliPaths: string[];
}

/** 옛 세션 메타데이터(`shadows/<dirName>.json`) 중 대화 기록 이전에 필요한 부분. */
export interface LegacySession {
    /** shadow 디렉터리 이름. 원격 호스트와 원격 경로의 해시다. */
    dirName: string;
    /** 로컬 CLI 의 작업 폴더였던 shadow 디렉터리 경로. 대화 기록의 cwd 값과 같다. */
    shadowPath: string;
    remoteAuthority: string;
    /** 원격 프로젝트의 POSIX 경로. */
    remotePath: string;
}
