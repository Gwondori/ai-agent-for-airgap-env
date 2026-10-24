import { describe, expect, it } from 'vitest';

import { decideWrapperSetting, executableFileName } from '../../setup/service';
import { CODEX_WRAPPER_STEM, CODEX_WRAPPER_STEMS, mergeWrapperConfig, parseWrapperConfig, wrapperConfigFileName } from './service';

const TARGET = '/Users/me/Library/Application Support/airlock/bin/airlock-codex-wrapper';

describe('codex wrapper files', () => {
    it('names the executable and the config file the wrapper reads', () => {
        expect(executableFileName(CODEX_WRAPPER_STEM, 'win32')).toBe('airlock-codex-wrapper.exe');
        expect(wrapperConfigFileName(CODEX_WRAPPER_STEM)).toBe('airlock-codex-wrapper.json');
    });
});

describe('chatgpt.cliExecutable decision', () => {
    it('replaces the probe wrapper and keeps a codex CLI the user pointed to', () => {
        expect(decideWrapperSetting('/Users/me/Library/Application Support/airlock-codex/bin/airlock-codex-wrapper', TARGET, false, CODEX_WRAPPER_STEMS)).toEqual({ action: 'set' });
        expect(decideWrapperSetting('/opt/codex/bin/codex', TARGET, false, CODEX_WRAPPER_STEMS)).toEqual({ action: 'set', migrateCliPath: '/opt/codex/bin/codex' });
        expect(decideWrapperSetting('C:\\tools\\codex.exe', 'C:\\Users\\me\\AppData\\Local\\airlock\\bin\\airlock-codex-wrapper.exe', true, CODEX_WRAPPER_STEMS)).toEqual({ action: 'set', migrateCliPath: 'C:\\tools\\codex.exe' });
        expect(decideWrapperSetting('/opt/my-codex-shim', TARGET, false, CODEX_WRAPPER_STEMS)).toEqual({ action: 'ask' });
    });
});

describe('wrapper config', () => {
    it('keeps only the fields the wrapper accepts', () => {
        expect(parseWrapperConfig({ cliPath: '/opt/codex', logLevel: 'debug', extra: 1, logDir: '' })).toEqual({ cliPath: '/opt/codex', logLevel: 'debug' });
        expect(parseWrapperConfig('nope')).toEqual({});
    });

    it('fills airlock values without overriding the user', () => {
        expect(mergeWrapperConfig({}, '/opt/codex', '/data/airlock/logs')).toEqual({ config: { cliPath: '/opt/codex', logDir: '/data/airlock/logs' }, changed: true });
        expect(mergeWrapperConfig({ cliPath: '/mine', logDir: '/my/logs' }, '/opt/codex', '/data/airlock/logs')).toEqual({ config: { cliPath: '/mine', logDir: '/my/logs' }, changed: false });
        expect(mergeWrapperConfig({ logLevel: 'debug' }, undefined, undefined)).toEqual({ config: { logLevel: 'debug' }, changed: false });
    });
});
