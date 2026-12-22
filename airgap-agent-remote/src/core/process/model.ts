/**
 * 원격 호스트의 프로세스 목록 모델.
 */

/** 프로세스 목록의 한 줄. */
export interface ProcessEntry {
    pid: number;
    parentPid: number;
    /** 프로세스 그룹 ID. */
    groupId: number;
    /** 한 글자 상태(R: 실행, S: 대기, Z: 끝났지만 거두어지지 않음 등). ps 로 읽은 경우 stat 열의 첫 글자다. */
    state: string;
    /** 명령줄 인자. ps 로 읽은 경우 공백으로 나눈 대략값이다. */
    args: string[];
}
