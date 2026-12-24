/**
 * File I/O for the local VS Code user settings files. Does not depend on the vscode API, so the uninstall hook can use it too.
 */

import { readdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const SETTINGS_FILE = 'settings.json';
const PROFILES_FOLDER = 'profiles';
const TEXT_ENCODING = 'utf8';

/** Settings files in the user settings folder: the default profile first, then the other profiles. Files that do not exist are included; reading them gives nothing. */
export async function userSettingsFiles(userDir: string): Promise<string[]> {
    const profiles = await readdir(path.join(userDir, PROFILES_FOLDER), { withFileTypes: true }).catch(() => []);
    const profileFiles = profiles.filter((entry) => entry.isDirectory()).map((entry) => path.join(userDir, PROFILES_FOLDER, entry.name, SETTINGS_FILE));
    return [path.join(userDir, SETTINGS_FILE), ...profileFiles];
}

/** Writes a settings file in place. Writing by rename would turn a settings file that is a symbolic link into a regular file. */
export async function writeSettingsFile(file: string, text: string): Promise<void> {
    await writeFile(file, text, TEXT_ENCODING);
}
