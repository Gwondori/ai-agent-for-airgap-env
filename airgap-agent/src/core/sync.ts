/**
 * globalState 설정 동기화 등록. setKeysForSync 는 확장의 동기화 키 목록을 통째로 바꾸므로,
 * 여러 도메인이 각자 부르면 앞서 등록한 키가 빠진다. 이 모듈이 키를 모아 한 목록으로 등록한다.
 */

import type * as vscode from 'vscode';

const syncedKeys = new Set<string>();

/** keys 를 지금까지 등록한 키와 합쳐 설정 동기화에 넣는다. */
export function syncGlobalState(context: vscode.ExtensionContext, keys: readonly string[]): void {
    for (const key of keys) {
        syncedKeys.add(key);
    }
    context.globalState.setKeysForSync([...syncedKeys]);
}
