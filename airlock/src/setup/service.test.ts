import { describe, expect, it } from 'vitest';

import { compareVersions, decideWrapperSetting, localDataDir, mergeEnvironmentVariables, needsRemoteInstall, wrapperBaseDir, wrapperFileName } from './service';

const TARGET = 'C:\\Users\\me\\AppData\\Local\\airlock\\bin\\airlock-wrapper.exe';

describe('wrapperFileName', () => {
    it('adds .exe only on Windows', () => {
        expect(wrapperFileName('win32')).toBe('airlock-wrapper.exe');
        expect(wrapperFileName('linux')).toBe('airlock-wrapper');
    });
});

describe('wrapper location', () => {
    it('follows the dirs::data_local_dir() rules of airlock-wrapper', () => {
        expect(localDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local');
        expect(localDataDir('win32', {}, 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local');
        expect(localDataDir('darwin', {}, '/Users/me')).toBe('/Users/me/Library/Application Support');
        expect(localDataDir('linux', { XDG_DATA_HOME: '/data/me' }, '/home/me')).toBe('/data/me');
        expect(localDataDir('linux', { XDG_DATA_HOME: 'relative' }, '/home/me')).toBe('/home/me/.local/share');
    });

    it('uses airlock.storageRoot when set and never the extension storage', () => {
        expect(wrapperBaseDir(undefined, 'win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local\\airlock');
        expect(wrapperBaseDir('D:\\airlock', 'win32', {}, 'C:\\Users\\me')).toBe('D:\\airlock');
        expect(wrapperBaseDir(undefined, 'linux', {}, '/home/me')).toBe('/home/me/.local/share/airlock');
    });

    it('moves a wrapper from the old extension storage location to the new one', () => {
        const old = 'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\globalStorage\\local.airlock\\bin\\airlock-wrapper.exe';
        expect(decideWrapperSetting(old, 'C:\\Users\\me\\AppData\\Local\\airlock\\bin\\airlock-wrapper.exe', true)).toEqual({ action: 'set' });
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
