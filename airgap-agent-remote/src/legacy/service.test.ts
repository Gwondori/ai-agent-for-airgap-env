import { describe, expect, it } from 'vitest';

import { classifyServer, deleteFailureReason, isLegacyExecServer, legacyAirlockDir, legacyCodexDir, legacyRunDir, ownerPidOf } from './service';

describe('legacy remote paths', () => {
    it('puts the old Codex data under ~/.airlock/codex', () => {
        expect(legacyAirlockDir('/home/user')).toBe('/home/user/.airlock');
        expect(legacyCodexDir('/home/user')).toBe('/home/user/.airlock/codex');
        expect(legacyRunDir('/home/user')).toBe('/home/user/.airlock/codex/run');
    });
});

describe('pid files', () => {
    it('reads the owner pid from the file name and the server pid from the content', () => {
        expect(ownerPidOf('987238.pid')).toBe(987238);
        expect(ownerPidOf('987238.txt')).toBeUndefined();
        expect(ownerPidOf('abc.pid')).toBeUndefined();
        expect(ownerPidOf('0.pid')).toBeUndefined();
    });
});

describe('process information', () => {
    it('recognizes only exec-servers started from the old Codex directory', () => {
        const dir = '/home/user/.airlock/codex';
        expect(isLegacyExecServer([`${dir}/26.1212.32238/linux-x86_64/codex`, 'exec-server', '--listen', 'ws://127.0.0.1:0'], dir)).toBe(true);
        expect(isLegacyExecServer([`${dir}/26.1212.32238/linux-x86_64/codex`, 'app-server'], dir)).toBe(false);
        expect(isLegacyExecServer(['/usr/local/bin/codex', 'exec-server'], dir)).toBe(false);
        expect(isLegacyExecServer([`${dir}-other/codex`, 'exec-server'], dir)).toBe(false);
        expect(isLegacyExecServer([], dir)).toBe(false);
    });
});

describe('classifyServer', () => {
    it('trusts the pid file owner first', () => {
        expect(classifyServer(987238, false, 1)).toBe('orphaned');
        expect(classifyServer(987238, true, 987238)).toBe('inUse');
        // If the owner of the pid file has exited, it is an ownerless server even if its parent changed to another process.
        expect(classifyServer(987238, false, 5000)).toBe('orphaned');
    });

    it('falls back to the parent pid without a pid file', () => {
        expect(classifyServer(undefined, false, 1)).toBe('orphaned');
        expect(classifyServer(undefined, false, 4321)).toBe('inUse');
        expect(classifyServer(undefined, false, undefined)).toBe('inUse');
    });
});

describe('deleteFailureReason', () => {
    const DIR = '/home/u/.airlock/codex';

    it('explains a permission error in plain words', () => {
        for (const code of ['EACCES', 'EPERM']) {
            const reason = deleteFailureReason(DIR, code, `${code}: permission denied, unlink '${DIR}/x'`);
            expect(reason).toContain(`Some files in ${DIR} could not be deleted because of their permissions.`);
            expect(reason).not.toContain(code);
        }
    });

    it('keeps the error text for other failures', () => {
        expect(deleteFailureReason(DIR, 'EBUSY', 'EBUSY: resource busy')).toBe(`Could not delete ${DIR}: EBUSY: resource busy`);
        expect(deleteFailureReason(DIR, undefined, 'boom')).toBe(`Could not delete ${DIR}: boom`);
    });
});
