import { describe, expect, it } from 'vitest';

import { compareVersions, decideWrapperSetting, deployedWrapperPath, executableFileName, localDataDir, needsRemoteInstall, parseInventory, wrapperBaseDir } from './service';

const TARGET = 'C:\\Users\\me\\AppData\\Local\\airlock\\bin\\airlock-wrapper.exe';
/** Claude Code 기준 판단 이름. 값은 claude-code/setup 의 CLAUDE_WRAPPER_STEMS 와 같다. */
const STEMS = { wrapper: 'airlock-wrapper', cli: 'claude' };

describe('executableFileName', () => {
    it('adds .exe only on Windows', () => {
        expect(executableFileName('airlock-wrapper', 'win32')).toBe('airlock-wrapper.exe');
        expect(executableFileName('airlock-wrapper', 'linux')).toBe('airlock-wrapper');
    });
});

describe('deployedWrapperPath', () => {
    it('returns the setting when it points to the Airlock wrapper itself', () => {
        expect(deployedWrapperPath(TARGET, 'airlock-wrapper', 'win32')).toBe(TARGET);
        expect(deployedWrapperPath('C:\\X\\AIRLOCK-WRAPPER.EXE', 'airlock-wrapper', 'win32')).toBe('C:\\X\\AIRLOCK-WRAPPER.EXE');
        expect(deployedWrapperPath(' /Users/me/Library/Application Support/airlock/bin/airlock-codex-wrapper ', 'airlock-codex-wrapper', 'darwin')).toBe('/Users/me/Library/Application Support/airlock/bin/airlock-codex-wrapper');
    });

    it('ignores other executables, similar names and relative paths', () => {
        expect(deployedWrapperPath(undefined, 'airlock-wrapper', 'linux')).toBeUndefined();
        expect(deployedWrapperPath('/usr/local/bin/claude', 'airlock-wrapper', 'linux')).toBeUndefined();
        expect(deployedWrapperPath('/opt/airlock-wrapper.sh', 'airlock-wrapper', 'linux')).toBeUndefined();
        expect(deployedWrapperPath('/opt/AIRLOCK-WRAPPER', 'airlock-wrapper', 'linux')).toBeUndefined();
        expect(deployedWrapperPath('bin/airlock-wrapper', 'airlock-wrapper', 'linux')).toBeUndefined();
    });
});

describe('wrapper location', () => {
    it('follows the dirs::data_local_dir() rules of the wrappers', () => {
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
        expect(decideWrapperSetting(old, 'C:\\Users\\me\\AppData\\Local\\airlock\\bin\\airlock-wrapper.exe', true, STEMS)).toEqual({ action: 'set' });
    });
});

describe('decideWrapperSetting', () => {
    it('sets an empty setting and keeps the same path regardless of case', () => {
        expect(decideWrapperSetting(undefined, TARGET, true, STEMS)).toEqual({ action: 'set' });
        expect(decideWrapperSetting('  ', TARGET, true, STEMS)).toEqual({ action: 'set' });
        expect(decideWrapperSetting(TARGET.toLowerCase(), TARGET, true, STEMS)).toEqual({ action: 'keep' });
    });

    it('moves a directly configured CLI so the wrapper keeps using it', () => {
        const cli = 'C:\\Users\\me\\NodeJS\\global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
        expect(decideWrapperSetting(cli, TARGET, true, STEMS)).toEqual({ action: 'set', migrateCliPath: cli });
        expect(decideWrapperSetting('/usr/local/bin/claude', '/home/me/.airlock/bin/airlock-wrapper', false, STEMS)).toEqual({ action: 'set', migrateCliPath: '/usr/local/bin/claude' });
    });

    it('replaces an airlock wrapper elsewhere and asks before replacing another wrapper', () => {
        expect(decideWrapperSetting('C:\\Users\\me\\AppData\\Local\\Temp\\Home\\airlock\\bin\\airlock-wrapper.exe', TARGET, true, STEMS)).toEqual({ action: 'set' });
        expect(decideWrapperSetting('C:\\tools\\my-wrapper.cmd', TARGET, true, STEMS)).toEqual({ action: 'ask' });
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

describe('parseInventory', () => {
    const inventory = { id: 'local.airlock-remote', version: '0.1.1', protocolVersion: 1, codexProtocolVersion: 1, duplicates: [{ id: 'gwondori.airlock-remote', version: '0.0.4' }], conflicts: ['airlock-remote.ping'] };

    it('accepts a well formed answer from the per-id status command', () => {
        expect(parseInventory(inventory)).toEqual(inventory);
    });

    it('drops malformed duplicate and conflict entries and rejects answers without identity', () => {
        expect(parseInventory({ ...inventory, duplicates: [{ id: 'x' }, 'y', { id: 'z', version: '1' }], conflicts: [1, 'airlock-remote.exec'] })).toEqual({ ...inventory, duplicates: [{ id: 'z', version: '1' }], conflicts: ['airlock-remote.exec'] });
        expect(parseInventory({ ...inventory, duplicates: undefined, conflicts: undefined })).toEqual({ ...inventory, duplicates: [], conflicts: [] });
        expect(parseInventory({ version: '0.0.4', protocolVersion: 1 })).toBeUndefined();
        expect(parseInventory({ id: 'local.airlock-remote', version: '0.1.1' })).toBeUndefined();
        expect(parseInventory(undefined)).toBeUndefined();
    });
});
