/**
 * 확장 제거 훅(package.json 의 `vscode:uninstall`).
 *
 * VS Code 는 확장을 지우면 다음 시작 때 이 스크립트를 별도 Node 프로세스로 실행하고, 끝나면 확장 저장소와 설치 폴더를 지운다
 * (VS Code 1.151 공유 프로세스). 업데이트로 옛 버전을 지울 때는 실행하지 않는다. vscode API 를 쓸 수 없고 5초 안에 끝나야 한다.
 * 표준 출력은 info, 표준 오류는 error 로 VS Code 의 공유 프로세스 로그에 확장 ID·버전과 함께 남는다.
 */

import * as path from 'node:path';

import { cleanUpRelaySettings } from './relay/uninstall';
import type { CleanupLog } from './relay/uninstall';

/** 번들 위치(dist)의 부모가 확장 설치 폴더다. */
const EXTENSION_DIR = path.dirname(__dirname);

const log: CleanupLog = {
    info: (message) => process.stdout.write(`${message}\n`),
    warn: (message) => process.stderr.write(`${message}\n`),
};

cleanUpRelaySettings(EXTENSION_DIR, log).catch((err: unknown) => {
    log.warn(`could not remove the relay settings: ${err}`);
    process.exitCode = 1;
});
