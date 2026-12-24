/**
 * Cleanup of relay settings when the extension is removed (file I/O). Does not depend on the vscode API. Shared by the running extension (adapter) and the uninstall hook (src/uninstall.ts).
 *
 * VS Code does not remove user settings when an extension is removed. If the extension is removed while the relay is on, the Remote-SSH proxy setting remains and the remote server keeps receiving this extension's
 * remote proxy port. If the remote extension remains, it opens that port and connects directly, but if the remote extension is gone too (removed, or the server folder was recreated),
 * all internet connections of remote programs fail.
 * So the written values are kept in a record file in the extension install folder, and the uninstall hook that VS Code runs at the next start removes only those values.
 * Why the record is in the install folder: the hook is not given the user data folder location and only knows its own location. The extension storage (globalStorage) is deleted after the hook finishes.
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { readTextFile, writeJsonFile } from '../core/files';
import type { RelayCleanupRecord, RelayHosts } from './model';
import { isExtensionVersionFolder, mergeCleanupEntries, parseCleanupRecord, withCleanupEntries, withoutRelayProxies } from './service';

/** Record file in the install folder. */
export const CLEANUP_RECORD_FILE = 'relay-cleanup.json';
const MANIFEST_FILE = 'package.json';
const SETTINGS_FILE = 'settings.json';
const PROFILES_FOLDER = 'profiles';
const TEXT_ENCODING = 'utf8';

export interface CleanupLog {
    info(message: string): void;
    warn(message: string): void;
}

async function readRecord(extensionDir: string): Promise<RelayCleanupRecord> {
    const text = await readTextFile(path.join(extensionDir, CLEANUP_RECORD_FILE));
    if (text === undefined) {
        return { entries: [] };
    }
    try {
        return parseCleanupRecord(JSON.parse(text));
    } catch {
        return { entries: [] };
    }
}

/**
 * Adds the turned-on host to the record. true if it changed.
 * When several windows write at once, an entry added by one may be lost, but each window adds it again when activated and when turning on the relay, so it is soon filled in.
 */
export async function recordCleanupEntries(extensionDir: string, userDir: string, hosts: RelayHosts): Promise<boolean> {
    const next = withCleanupEntries(await readRecord(extensionDir), userDir, hosts);
    if (!next) {
        return false;
    }
    await writeJsonFile(path.join(extensionDir, CLEANUP_RECORD_FILE), next);
    return true;
}

/** Reads the extension ID (`publisher.name`) from the manifest in the install folder. */
async function extensionId(extensionDir: string): Promise<string | undefined> {
    try {
        const manifest = JSON.parse(await readFile(path.join(extensionDir, MANIFEST_FILE), TEXT_ENCODING)) as { publisher?: unknown; name?: unknown };
        return typeof manifest.publisher === 'string' && typeof manifest.name === 'string' ? `${manifest.publisher}.${manifest.name}` : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Install folders to look for the record in: this folder and other version folders of the same extension (which will be removed together).
 * The hook runs from the highest version folder, but if that version was never activated after an update, the record is only in the old version folder.
 */
async function recordFolders(extensionDir: string): Promise<string[]> {
    const id = await extensionId(extensionDir);
    if (!id) {
        return [extensionDir];
    }
    const parent = path.dirname(extensionDir);
    const names = await readdir(parent).catch((): string[] => []);
    const others = names.filter((name) => isExtensionVersionFolder(name, id)).map((name) => path.join(parent, name)).filter((folder) => folder !== extensionDir);
    return [extensionDir, ...others];
}

/** Settings files in the user settings folder: the default profile and other profiles. The Remote-SSH proxy setting is stored separately for each profile. */
async function settingsFiles(userDir: string): Promise<string[]> {
    const profiles = await readdir(path.join(userDir, PROFILES_FOLDER), { withFileTypes: true }).catch(() => []);
    const profileFiles = profiles.filter((entry) => entry.isDirectory()).map((entry) => path.join(userDir, PROFILES_FOLDER, entry.name, SETTINGS_FILE));
    return [path.join(userDir, SETTINGS_FILE), ...profileFiles];
}

/** Body of the uninstall hook. Removes from the settings of all profiles in that user settings folder the Remote-SSH proxy entries identical to the values in the record. */
export async function cleanUpRelaySettings(extensionDir: string, log: CleanupLog): Promise<void> {
    const records = await Promise.all((await recordFolders(extensionDir)).map(readRecord));
    const entries = mergeCleanupEntries(records);
    if (entries.length === 0) {
        log.info('no relay settings to remove');
        return;
    }
    for (const userDir of new Set(entries.map((entry) => entry.userDir))) {
        const own = entries.filter((entry) => entry.userDir === userDir);
        for (const file of await settingsFiles(userDir)) {
            const text = await readTextFile(file);
            if (text === undefined) {
                continue;
            }
            const result = withoutRelayProxies(text, own);
            if (!result) {
                continue;
            }
            try {
                // Write in place. Writing by rename would turn a settings file that is a symbolic link into a regular file.
                await writeFile(file, result.text, TEXT_ENCODING);
                log.info(`removed ${result.removed.join(', ')} from ${file}`);
            } catch (err) {
                log.warn(`could not update ${file}: ${err}`);
            }
        }
    }
}
