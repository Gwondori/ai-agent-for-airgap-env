/**
 * Extension uninstall hook (`vscode:uninstall` in package.json).
 *
 * After an extension is removed, VS Code runs this script in a separate Node process at the next startup, and then deletes the extension storage and install folder
 * (VS Code 1.151 shared process). It is not run when an old version is removed by an update. The vscode API is unavailable and it must finish within 5 seconds.
 * Standard output is logged as info and standard error as error in VS Code's shared process log, together with the extension ID and version.
 */

import * as path from 'node:path';

import { cleanUpRelaySettings } from './relay/uninstall';
import type { CleanupLog } from './relay/uninstall';

/** The parent of the bundle location (dist) is the extension install folder. */
const EXTENSION_DIR = path.dirname(__dirname);

const log: CleanupLog = {
    info: (message) => process.stdout.write(`${message}\n`),
    warn: (message) => process.stderr.write(`${message}\n`),
};

cleanUpRelaySettings(EXTENSION_DIR, log).catch((err: unknown) => {
    log.warn(`could not remove the relay settings: ${err}`);
    process.exitCode = 1;
});
