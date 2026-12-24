/**
 * Registration of globalState settings sync. setKeysForSync replaces the extension's whole sync key list,
 * so if each domain calls it on its own, keys registered earlier are lost. This module collects the keys and registers them as one list.
 */

import type * as vscode from 'vscode';

const syncedKeys = new Set<string>();

/** Merges keys with the keys registered so far and adds them to settings sync. */
export function syncGlobalState(context: vscode.ExtensionContext, keys: readonly string[]): void {
    for (const key of keys) {
        syncedKeys.add(key);
    }
    context.globalState.setKeysForSync([...syncedKeys]);
}
