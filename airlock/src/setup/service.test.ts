import { describe, expect, it } from 'vitest';

import { compareVersions, decideWrapperSetting, mergeEnvironmentVariables, needsRemoteInstall, wrapperFileName } from './service';

const TARGET = 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\gwondori.airlock\\bin\\airlock-wrapper.exe';

describe('wrapperFileName', () => {
    it('adds .exe only on Windows', () => {
        expect(wrapperFileName('win32')).toBe('airlock-wrapper.exe');
        expect(wrapperFileName('linux')).toBe('airlock-wrapper');
    });
});

describe('decideWrapperSetting', () => {
    it('sets an empty setting and keeps the same path regardless of case', () => {
        expect(decideWrapperSetting(undefined, TARGET, true)).toEqual({ action: 'set' });
        expect(decideWrapperSetting('  ', TARGET, true)).toEqual({ action: 'set' });
        expect(decideWrapperSetting(TARGET.toLowerCase(), TARGET, true)).toEqual({ action: 'keep' });
    });

    it('moves a directly configured Claude CLI to AIRLOCK_CLI_PATH', () => {
        const cli = 'C:\\Users\\me\\NodeJS\\global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
        expect(decideWrapperSetting(cli, TARGET, true)).toEqual({ action: 'set', migrateCliPath: cli });
        expect(decideWrapperSetting('/usr/local/bin/claude', '/home/me/.airlock/bin/airlock-wrapper', false)).toEqual({ action: 'set', migrateCliPath: '/usr/local/bin/claude' });
    });

    it('replaces an airlock wrapper elsewhere and asks before replacing another wrapper', () => {
        expect(decideWrapperSetting('C:\\Users\\me\\AppData\\Local\\Temp\\Home\\airlock\\bin\\airlock-wrapper.exe', TARGET, true)).toEqual({ action: 'set' });
        expect(decideWrapperSetting('C:\\tools\\my-wrapper.cmd', TARGET, true)).toEqual({ action: 'ask' });
    });
});

describe('mergeEnvironmentVariables', () => {
    it('adds only missing names and reports whether anything changed', () => {
        const existing = [{ name: 'AIRLOCK_LOG_DIR', value: 'C:\\mine' }];
        expect(mergeEnvironmentVariables(existing, [{ name: 'AIRLOCK_LOG_DIR', value: 'C:\\other' }])).toEqual({ variables: existing, changed: false });
        expect(mergeEnvironmentVariables(existing, [{ name: 'AIRLOCK_CLI_PATH', value: 'C:\\claude.exe' }])).toEqual({ variables: [...existing, { name: 'AIRLOCK_CLI_PATH', value: 'C:\\claude.exe' }], changed: true });
    });
});

describe('versions', () => {
    it('compares dotted numeric versions', () => {
        expect(compareVersions('0.0.2', '0.0.10')).toBeLessThan(0);
        expect(compareVersions('1.2', '1.2.0')).toBe(0);
        expect(compareVersions('2.0.0', '1.9.9')).toBeGreaterThan(0);
    });

    it('installs when missing or older', () => {
        expect(needsRemoteInstall(undefined, '0.0.3')).toBe(true);
        expect(needsRemoteInstall('0.0.2', '0.0.3')).toBe(true);
        expect(needsRemoteInstall('0.0.3', '0.0.3')).toBe(false);
        expect(needsRemoteInstall('0.0.4', '0.0.3')).toBe(false);
    });
});
