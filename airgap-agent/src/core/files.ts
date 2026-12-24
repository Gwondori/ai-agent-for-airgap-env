/*
 * Shared functions for local files. Several windows read and write the same file, so writes go to a temp file and are then renamed in one step.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const TEXT_ENCODING = 'utf8';
const JSON_INDENT = 4;
const TEMP_SUFFIX = '.tmp';

/** Reads a text file. undefined if it is missing or unreadable. */
export async function readTextFile(file: string): Promise<string | undefined> {
    try {
        return await readFile(file, TEXT_ENCODING);
    } catch {
        return undefined;
    }
}

/** Writes a value as JSON. Goes through a temp file so another window never sees an incomplete file while reading. */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}${TEMP_SUFFIX}`;
    await writeFile(temp, `${JSON.stringify(value, null, JSON_INDENT)}\n`, TEXT_ENCODING);
    await rename(temp, file);
}
