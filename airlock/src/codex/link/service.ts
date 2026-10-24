/**
 * Codex 채팅 파일 링크 대리 파일 로직. 순수 함수로만 구성하여 vscode 없이 테스트한다.
 *
 * Codex 화면은 절대경로 링크만 파일 링크로 보고, 공식 확장은 절대경로를 로컬 파일로만 연다.
 * 그래서 airlock-codex-wrapper 가 답변 속 원격 파일 링크마다 shadow 옆 디렉터리에 대리 파일을 만들고 링크 대상을 그 경로로 바꾼다.
 * 대리 파일 첫 줄에는 원격 경로가 있으므로, 대리 파일이 열리면 첫 줄을 읽어 원격 파일로 바꿔 연다.
 */

/** shadow 디렉터리 이름 뒤에 붙는 대리 파일 디렉터리 접미어. airlock-codex-wrapper 의 LINK_DIR_SUFFIX 와 같다. */
const CODEX_LINKS_SUFFIX = '.codex-links';
/** 대리 파일 첫 줄의 시작 문구. 뒤에 공백 하나와 원격 경로가 온다. airlock-codex-wrapper 의 PLACEHOLDER_HEADER 와 같다. */
export const CODEX_PLACEHOLDER_PREFIX = 'Airlock placeholder for the remote file';
const HEADER_SEPARATOR = ' ';
const REMOTE_SEPARATOR = '/';

/** shadow 디렉터리 옆에 둘 대리 파일 디렉터리 이름. */
export function codexLinkDirName(dirName: string): string {
    return `${dirName}${CODEX_LINKS_SUFFIX}`;
}

/** 대리 파일 첫 줄에서 원격 경로를 꺼낸다. 형식이 다르면 undefined. */
export function parsePlaceholderHeader(line: string): string | undefined {
    const prefix = `${CODEX_PLACEHOLDER_PREFIX}${HEADER_SEPARATOR}`;
    if (!line.startsWith(prefix)) {
        return undefined;
    }
    const remotePath = line.slice(prefix.length);
    return remotePath.startsWith(REMOTE_SEPARATOR) ? remotePath : undefined;
}
