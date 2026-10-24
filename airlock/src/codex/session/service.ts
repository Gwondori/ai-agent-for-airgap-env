/**
 * Codex 세션 파일 구성 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * Codex 는 작업 폴더(shadow)의 파일을 읽지 않는다. wrapper 가 요청의 작업 폴더를 원격 경로로 바꾸기 때문이다.
 * 그래서 shadow 안에는 아무것도 두지 않고, shadow 옆에 wrapper 용 세션 메타데이터만 둔다.
 */

import type { ShadowPlan } from '../../shadow/model';
import type { CodexSessionMetadata } from './model';

/** 공식 Codex 확장 ID. */
export const CODEX_EXTENSION_ID = 'openai.chatgpt';
/** wrapper 와 공유하는 세션 메타데이터 형식 버전. airlock-codex-wrapper 의 SESSION_METADATA_VERSION 과 같다. */
export const CODEX_SESSION_METADATA_VERSION = 1;
/** exec-server 가 아직 준비되지 않았음을 뜻하는 주소. */
export const PENDING_EXEC_SERVER_URL = '';

/** shadow 디렉터리 이름 뒤에 붙는 메타데이터 파일 접미어. airlock-codex-wrapper 의 METADATA_SUFFIX 와 같다. */
const METADATA_SUFFIX = '.codex.json';
/** 원격 환경 id 접두어. id 는 영숫자, -, _ 로 64자 이내여야 한다 (Codex environments.toml 규칙). */
const ENVIRONMENT_ID_PREFIX = 'airlock-';

/** shadow 디렉터리 옆에 둘 Codex 세션 메타데이터 파일 이름. wrapper 는 작업 폴더 이름에 .codex.json 을 붙여 찾는다. */
export function codexMetadataFileName(dirName: string): string {
    return `${dirName}${METADATA_SUFFIX}`;
}

/** shadow 별 원격 환경 id. 창마다 같은 원격 폴더면 같은 id 가 된다. */
export function environmentIdFor(dirName: string): string {
    return `${ENVIRONMENT_ID_PREFIX}${dirName}`;
}

/** Codex 세션 메타데이터를 만든다. 접속 정보가 없으면 준비 중 상태로 둔다. */
export function buildCodexSessionMetadata(plan: ShadowPlan, shadowPath: string, execServerUrl: string = PENDING_EXEC_SERVER_URL, authBearerToken?: string): CodexSessionMetadata {
    const metadata: CodexSessionMetadata = {
        version: CODEX_SESSION_METADATA_VERSION,
        shadowPath,
        remoteAuthority: plan.remoteAuthority,
        remotePath: plan.remotePath,
        environmentId: environmentIdFor(plan.dirName),
        execServerUrl,
    };
    return authBearerToken === undefined ? metadata : { ...metadata, authBearerToken };
}

/** 메타데이터 파일 내용이 접속 정보가 채워진 현재 형식인지 확인한다. 아니면 준비 중 상태로 다시 쓴다. */
export function hasEndpoint(raw: unknown, plan: ShadowPlan, shadowPath: string): boolean {
    if (typeof raw !== 'object' || raw === null) {
        return false;
    }
    const metadata = raw as Partial<CodexSessionMetadata>;
    return metadata.version === CODEX_SESSION_METADATA_VERSION && metadata.shadowPath === shadowPath && metadata.remotePath === plan.remotePath && typeof metadata.execServerUrl === 'string' && metadata.execServerUrl !== PENDING_EXEC_SERVER_URL;
}
