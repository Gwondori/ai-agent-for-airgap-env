import { describe, expect, it } from 'vitest';

import { executableFileName } from '../../setup/service';
import { mergeEnvironmentVariables, WRAPPER_STEM } from './service';

describe('wrapper file name', () => {
    it('keeps the name existing claudeProcessWrapper settings point to', () => {
        expect(executableFileName(WRAPPER_STEM, 'win32')).toBe('airlock-wrapper.exe');
        expect(executableFileName(WRAPPER_STEM, 'darwin')).toBe('airlock-wrapper');
    });
});

describe('mergeEnvironmentVariables', () => {
    it('adds only missing names and reports whether anything changed', () => {
        const existing = [{ name: 'AIRLOCK_LOG_DIR', value: 'C:\\mine' }];
        expect(mergeEnvironmentVariables(existing, [{ name: 'AIRLOCK_LOG_DIR', value: 'C:\\other' }])).toEqual({ variables: existing, changed: false });
        expect(mergeEnvironmentVariables(existing, [{ name: 'AIRLOCK_CLI_PATH', value: 'C:\\claude.exe' }])).toEqual({ variables: [...existing, { name: 'AIRLOCK_CLI_PATH', value: 'C:\\claude.exe' }], changed: true });
    });
});
