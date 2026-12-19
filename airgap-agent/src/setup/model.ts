/**
 * 원격 확장 설치 도메인 데이터 타입. vscode API 에 의존하지 않는다.
 */

/** 로컬 확장 패키지에 함께 들어 있는 원격 확장 정보. 패키징 스크립트(scripts/bundle.mjs)가 기록한다. */
export interface BundledRemote {
    version: string;
    /** 확장 ID(`<publisher>.<name>`). 확장 ID 별 상태 확인 명령을 부르는 데 쓴다. */
    id: string;
}
