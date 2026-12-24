/**
 * Pure functions for the local VS Code user settings files (`settings.json`, JSONC).
 *
 * Some settings must be edited in the file instead of through the configuration API. In a remote window, an update of a machine-scoped setting
 * (for example `claudeCode.claudeProcessWrapper`) goes to the remote machine settings, not to the local user settings file, and the uninstall hook
 * has no configuration API at all. Shared by the old Airlock settings cleanup and the internet relay cleanup.
 */

import * as path from 'node:path';

import { applyEdits, modify, parse } from 'jsonc-parser';
import type { JSONPath, ParseError } from 'jsonc-parser';

/** Parent folder name of the extension storage folder (`<user data>/User/globalStorage`). */
const GLOBAL_STORAGE_FOLDER = 'globalStorage';
/** Indentation used when an edit adds text. VS Code writes settings files with 4 spaces by default. */
const SETTINGS_TAB_SIZE = 4;
const CRLF = '\r\n';
const LF = '\n';
const JSONC_OPTIONS = { allowTrailingComma: true };

/** One edit of a settings file: the JSON path and the new value. `undefined` removes the entry. */
export interface SettingsEdit {
    path: JSONPath;
    value: unknown;
}

/**
 * Gets the VS Code user settings folder from the extension storage folder (`globalStorageUri`). The storage of the local extension host is
 * `<user data>/User/globalStorage/<extension ID>` of the default profile regardless of the profile (VS Code 1.151). undefined if it is not of that form.
 */
export function userDirFromGlobalStorage(storageDir: string): string | undefined {
    const parent = path.dirname(storageDir);
    return path.basename(parent) === GLOBAL_STORAGE_FOLDER ? path.dirname(parent) : undefined;
}

/** Parses a settings file. undefined if it has syntax errors or is not an object, so that a file this extension cannot read is never rewritten. */
export function parseSettings(text: string): Record<string, unknown> | undefined {
    const errors: ParseError[] = [];
    const root: unknown = parse(text, errors, JSONC_OPTIONS);
    if (errors.length > 0 || typeof root !== 'object' || root === null || Array.isArray(root)) {
        return undefined;
    }
    return root as Record<string, unknown>;
}

/** Applies the edits in order. Comments, formatting and other entries are kept, and the file's line ending is used. */
export function editSettings(text: string, edits: readonly SettingsEdit[]): string {
    const options = { formattingOptions: { insertSpaces: true, tabSize: SETTINGS_TAB_SIZE, eol: text.includes(CRLF) ? CRLF : LF } };
    let result = text;
    for (const edit of edits) {
        result = applyEdits(result, modify(result, edit.path, edit.value, options));
    }
    return result;
}
