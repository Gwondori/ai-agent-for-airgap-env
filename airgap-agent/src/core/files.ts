/*
 * 로컬 파일 공용 함수. 여러 창이 같은 파일을 읽고 쓰므로 쓰기는 임시 파일에 쓴 뒤 이름을 바꿔 한 번에 바꾼다.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

const TEXT_ENCODING = 'utf8';
const JSON_INDENT = 4;
const TEMP_SUFFIX = '.tmp';

/** 텍스트 파일을 읽는다. 없거나 읽을 수 없으면 undefined. */
export async function readTextFile(file: string): Promise<string | undefined> {
    try {
        return await readFile(file, TEXT_ENCODING);
    } catch {
        return undefined;
    }
}

/** 값을 JSON 으로 기록한다. 다른 창이 읽는 도중의 불완전한 파일을 보지 않도록 임시 파일을 거친다. */
export async function writeJsonFile(file: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}${TEMP_SUFFIX}`;
    await writeFile(temp, `${JSON.stringify(value, null, JSON_INDENT)}\n`, TEXT_ENCODING);
    await rename(temp, file);
}
