import { describe, expect, it } from 'vitest';

import { editSettings, parseSettings } from '../core/settings/service';
import type { AgentSettings } from './model';
import { agentSettingsFrom, findLegacyExtensions, isLegacyWrapper, legacyCodexConfigPath, legacySessionDirNames, legacyShadowDirName, legacyShadowPath, legacyStorageRoots, legacyWorkspaceRemote, legacyWrapperDirs, localDataDir, mergeLegacySessions, needsSettingsCleanup, parseEnvironmentVariables, parseLegacyCodexCliPath, parseLegacyRemoteCleanup, parseLegacyRemoteData, parseLegacySession, parseLegacySessionList, planSettingsCleanup, settingsCleanupEdits, settingsCleanupNames } from './service';

const SHADOW = '/Users/u/Library/Application Support/Code/User/globalStorage/local.airlock/shadows/dce23cdc646c2e1e';
const REMOTE = '/home/user/works/clearfog-bsp';
const LEGACY_COMMANDS = { commands: [{ command: 'airlock.attach' }, { command: 'airlock.detach' }] };

describe('findLegacyExtensions', () => {
    it('finds the old Airlock under any publisher and ignores look-alikes', () => {
        const extensions = [
            { id: 'local.airlock', packageJSON: { name: 'airlock', version: '0.1.2', contributes: LEGACY_COMMANDS } },
            { id: 'someone.airlock', packageJSON: { name: 'airlock', version: '0.0.4', contributes: LEGACY_COMMANDS } },
            { id: 'vendor.airlock', packageJSON: { name: 'airlock', version: '9.0.0', contributes: { commands: [{ command: 'vendor.run' }] } } },
            { id: 'local.ai-agent-for-airgap-env', packageJSON: { name: 'ai-agent-for-airgap-env', version: '0.2.0' } },
        ];
        expect(findLegacyExtensions(extensions)).toEqual([
            { id: 'local.airlock', version: '0.1.2' },
            { id: 'someone.airlock', version: '0.0.4' },
        ]);
    });
});

describe('isLegacyWrapper', () => {
    it('matches the wrapper file name on each platform', () => {
        expect(isLegacyWrapper('/Users/u/Library/Application Support/airlock/bin/airlock-wrapper', 'airlock-wrapper', false)).toBe(true);
        expect(isLegacyWrapper('C:\\Users\\U\\AppData\\Local\\airlock\\bin\\Airlock-Wrapper.EXE', 'airlock-wrapper', true)).toBe(true);
        expect(isLegacyWrapper('/opt/airlock-wrapper.sh', 'airlock-wrapper', false)).toBe(false);
        expect(isLegacyWrapper('/usr/local/bin/claude', 'airlock-wrapper', false)).toBe(false);
        expect(isLegacyWrapper('/x/airlock-codex-wrapper', 'airlock-wrapper', false)).toBe(false);
        expect(isLegacyWrapper(undefined, 'airlock-wrapper', false)).toBe(false);
        expect(isLegacyWrapper('  ', 'airlock-wrapper', false)).toBe(false);
    });
});

describe('planSettingsCleanup', () => {
    const LEGACY: AgentSettings = {
        claudeWrapper: '/Users/u/Library/Application Support/airlock/bin/airlock-wrapper',
        claudeEnvironment: [
            { name: 'AIRLOCK_CLI_PATH', value: '/usr/local/bin/claude' },
            { name: 'AIRLOCK_LOG_DIR', value: '/tmp/logs' },
            { name: 'HTTPS_PROXY', value: 'http://proxy:8080' },
        ],
        codexExecutable: '/Users/u/Library/Application Support/airlock/bin/airlock-codex-wrapper',
    };

    it('clears the wrappers, drops only the AIRLOCK_* variables and reports the CLIs it does not restore', () => {
        const plan = planSettingsCleanup(LEGACY, '/opt/codex/bin/codex', false);
        expect(plan.clearClaudeWrapper).toBe(true);
        expect(plan.clearCodexExecutable).toBe(true);
        expect(plan.claudeEnvironment).toEqual([{ name: 'HTTPS_PROXY', value: 'http://proxy:8080' }]);
        expect(plan.previousCliPaths).toEqual(['/usr/local/bin/claude', '/opt/codex/bin/codex']);
        expect(needsSettingsCleanup(plan)).toBe(true);
    });

    it('leaves settings that the old Airlock did not make', () => {
        const plan = planSettingsCleanup({ claudeWrapper: '/usr/local/bin/my-wrapper', claudeEnvironment: [{ name: 'FOO', value: '1' }], codexExecutable: '/opt/codex' }, '/ignored', false);
        expect(plan).toEqual({ clearClaudeWrapper: false, claudeEnvironment: undefined, clearCodexExecutable: false, previousCliPaths: [] });
        expect(needsSettingsCleanup(plan)).toBe(false);
    });

    it('still removes leftover AIRLOCK_* variables after the wrapper setting is gone', () => {
        const plan = planSettingsCleanup({ claudeWrapper: undefined, claudeEnvironment: [{ name: 'AIRLOCK_LOG_LEVEL', value: 'debug' }], codexExecutable: undefined }, undefined, false);
        expect(plan.claudeEnvironment).toEqual([]);
        expect(needsSettingsCleanup(plan)).toBe(true);
    });
});

describe('cleaning the user settings file', () => {
    const FILE = [
        '{',
        '    // my settings',
        '    "editor.tabSize": 4,',
        '    "claudeCode.claudeProcessWrapper": "/Users/u/Library/Application Support/airlock/bin/airlock-wrapper",',
        '    "claudeCode.environmentVariables": [',
        '        { "name": "AIRLOCK_CLI_PATH", "value": "/usr/local/bin/claude" },',
        '        { "name": "HTTPS_PROXY", "value": "http://proxy:8080" },',
        '        { "name": "ODD", "value": 1 },',
        '    ],',
        '    "chatgpt.cliExecutable": "/Users/u/Library/Application Support/airlock/bin/airlock-codex-wrapper",',
        '}',
        '',
    ].join('\n');

    it('reads the settings from the file content', () => {
        const settings = agentSettingsFrom(parseSettings(FILE) ?? {});
        expect(settings.claudeWrapper).toContain('airlock-wrapper');
        expect(settings.claudeEnvironment.map((variable) => variable.name)).toEqual(['AIRLOCK_CLI_PATH', 'HTTPS_PROXY']);
        expect(settings.codexExecutable).toContain('airlock-codex-wrapper');
    });

    it('removes only what the old Airlock made and keeps comments and other entries', () => {
        const settings = parseSettings(FILE) ?? {};
        const plan = planSettingsCleanup(agentSettingsFrom(settings), undefined, false);
        expect(settingsCleanupNames(plan)).toEqual(['claudeCode.claudeProcessWrapper', 'claudeCode.environmentVariables', 'chatgpt.cliExecutable']);
        const result = editSettings(FILE, settingsCleanupEdits(settings, plan));
        expect(result).toContain('// my settings');
        expect(parseSettings(result)).toEqual({
            'editor.tabSize': 4,
            'claudeCode.environmentVariables': [{ name: 'HTTPS_PROXY', value: 'http://proxy:8080' }, { name: 'ODD', value: 1 }],
        });
    });

    it('removes the environment setting when only old entries were in it', () => {
        const settings = { 'claudeCode.environmentVariables': [{ name: 'AIRLOCK_LOG_LEVEL', value: 'debug' }] };
        const plan = planSettingsCleanup(agentSettingsFrom(settings), undefined, false);
        expect(settingsCleanupEdits(settings, plan)).toEqual([{ path: ['claudeCode.environmentVariables'], value: undefined }]);
    });
});

describe('parseEnvironmentVariables', () => {
    it('keeps only name and value pairs', () => {
        expect(parseEnvironmentVariables([{ name: 'A', value: '1' }, { name: '', value: '2' }, { name: 'B' }, 'C', null])).toEqual([{ name: 'A', value: '1' }]);
        expect(parseEnvironmentVariables(undefined)).toEqual([]);
    });
});

describe('legacy Codex wrapper config', () => {
    it('sits next to the wrapper executable', () => {
        expect(legacyCodexConfigPath('/a/bin/airlock-codex-wrapper', false)).toBe('/a/bin/airlock-codex-wrapper.json');
        expect(legacyCodexConfigPath('C:\\a\\bin\\airlock-codex-wrapper.exe', true)).toBe('C:\\a\\bin\\airlock-codex-wrapper.json');
    });

    it('yields the user CLI path only when present', () => {
        expect(parseLegacyCodexCliPath({ cliPath: '/opt/codex', logLevel: 'info' })).toBe('/opt/codex');
        expect(parseLegacyCodexCliPath({ cliPath: '' })).toBeUndefined();
        expect(parseLegacyCodexCliPath(null)).toBeUndefined();
    });
});

describe('legacy locations', () => {
    it('follows the old local data rules', () => {
        expect(localDataDir('darwin', {}, '/Users/u')).toBe('/Users/u/Library/Application Support');
        expect(localDataDir('linux', { XDG_DATA_HOME: '/data' }, '/home/u')).toBe('/data');
        expect(localDataDir('linux', {}, '/home/u')).toBe('/home/u/.local/share');
        expect(localDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local' }, 'C:\\Users\\U')).toBe('C:\\Users\\U\\AppData\\Local');
    });

    it('lists the wrapper and log directories', () => {
        expect(legacyWrapperDirs(undefined, 'darwin', {}, '/Users/u')).toEqual(['/Users/u/Library/Application Support/airlock/bin', '/Users/u/Library/Application Support/airlock/logs']);
        expect(legacyWrapperDirs('D:\\airlock', 'win32', {}, 'C:\\Users\\U')).toEqual(['D:\\airlock\\bin', 'D:\\airlock\\logs']);
    });

    it('puts the storage root override first and lowercases extension ids', () => {
        const parent = '/Users/u/Library/Application Support/Code/User/globalStorage';
        expect(legacyStorageRoots(parent, undefined, ['Someone.Airlock', 'local.airlock'], false)).toEqual([`${parent}/local.airlock`, `${parent}/someone.airlock`]);
        expect(legacyStorageRoots(parent, '/data/airlock', [], false)).toEqual(['/data/airlock', `${parent}/local.airlock`]);
    });

    it('recomputes the old shadow name from the remote host and path', () => {
        expect(legacyShadowDirName('ssh-remote+cm3588-local', '/home/gwondori/works/clearfog-bsp')).toBe('dce23cdc646c2e1e');
        expect(legacyShadowPath('/s/local.airlock', 'ssh-remote+cm3588-local', '/home/gwondori/works/clearfog-bsp', false)).toBe('/s/local.airlock/shadows/dce23cdc646c2e1e');
    });
});

describe('legacy session metadata', () => {
    it('picks only session metadata files', () => {
        const names = ['b1.json', 'a1', 'a1.json', 'a1.mcp.json', 'a1.session.json', 'a1.codex.json', 'a1.codex-links', '.json'];
        expect(legacySessionDirNames(names)).toEqual(['a1', 'b1']);
    });

    it('reads the fields needed for migration', () => {
        const text = JSON.stringify({ version: 1, shadowPath: SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: REMOTE, dropAddDirs: [REMOTE], mcpConfigPath: `${SHADOW}.mcp.json` });
        expect(parseLegacySession('dce23cdc646c2e1e', text)).toEqual({ dirName: 'dce23cdc646c2e1e', shadowPath: SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: REMOTE });
    });

    it('rejects broken or incomplete metadata', () => {
        expect(parseLegacySession('x', '{')).toBeUndefined();
        expect(parseLegacySession('x', 'null')).toBeUndefined();
        expect(parseLegacySession('x', JSON.stringify({ shadowPath: SHADOW, remotePath: REMOTE }))).toBeUndefined();
        expect(parseLegacySession('x', JSON.stringify({ shadowPath: '', remoteAuthority: 'a', remotePath: REMOTE }))).toBeUndefined();
    });

    it('merges a saved copy with newly found metadata by shadow path', () => {
        const saved = [{ dirName: 'b', shadowPath: '/s/b', remoteAuthority: 'old', remotePath: '/p' }, { dirName: 'a', shadowPath: '/s/a', remoteAuthority: 'h', remotePath: '/q' }];
        const found = [{ dirName: 'b', shadowPath: '/s/b', remoteAuthority: 'new', remotePath: '/p' }];
        expect(mergeLegacySessions(saved, found).map((session) => `${session.dirName}:${session.remoteAuthority}`)).toEqual(['a:h', 'b:new']);
    });

    it('reads a saved list and drops broken entries', () => {
        const text = JSON.stringify({ version: 1, sessions: [{ dirName: 'a', shadowPath: '/s/a', remoteAuthority: 'h', remotePath: '/q' }, { dirName: 'b' }, 'x'] });
        expect(parseLegacySessionList(text)).toEqual([{ dirName: 'a', shadowPath: '/s/a', remoteAuthority: 'h', remotePath: '/q' }]);
        expect(parseLegacySessionList('oops')).toEqual([]);
    });
});

describe('legacyWorkspaceRemote', () => {
    const remote = { scheme: 'vscode-remote', authority: 'ssh-remote+host', path: REMOTE, fsPath: REMOTE };

    it('finds the remote folder of an old Airlock workspace', () => {
        const shadow = { scheme: 'file', authority: '', path: SHADOW, fsPath: SHADOW };
        expect(legacyWorkspaceRemote([shadow, remote])).toEqual({ authority: 'ssh-remote+host', path: REMOTE });
        const windowsShadow = { scheme: 'file', authority: '', path: '/c:/x/shadows/dce23cdc646c2e1e', fsPath: 'c:\\x\\shadows\\dce23cdc646c2e1e' };
        expect(legacyWorkspaceRemote([windowsShadow, remote])).toEqual({ authority: 'ssh-remote+host', path: REMOTE });
    });

    it('ignores ordinary windows', () => {
        expect(legacyWorkspaceRemote([remote])).toBeUndefined();
        expect(legacyWorkspaceRemote([{ scheme: 'file', authority: '', path: '/x/shadows/abc', fsPath: '/x/shadows/abc' }, remote])).toBeUndefined();
        expect(legacyWorkspaceRemote([{ scheme: 'file', authority: '', path: SHADOW, fsPath: SHADOW }])).toBeUndefined();
    });
});

describe('remote extension answers about the old Airlock data', () => {
    it('accepts well-formed data and rejects anything else', () => {
        const data = { path: '/home/user/.airlock/codex', exists: true, bytes: 1395864371, inUse: 0, orphaned: 1 };
        expect(parseLegacyRemoteData(data)).toEqual(data);
        expect(parseLegacyRemoteData({ ...data, bytes: -1 })).toBeUndefined();
        expect(parseLegacyRemoteData({ ...data, inUse: 1.5 })).toBeUndefined();
        expect(parseLegacyRemoteData({ ...data, exists: 'yes' })).toBeUndefined();
        expect(parseLegacyRemoteData(undefined)).toBeUndefined();
    });

    it('keeps the reason only when there is one', () => {
        expect(parseLegacyRemoteCleanup({ removed: true, stopped: 1 })).toEqual({ removed: true, stopped: 1 });
        expect(parseLegacyRemoteCleanup({ removed: false, stopped: 0, reason: 'in use' })).toEqual({ removed: false, stopped: 0, reason: 'in use' });
        expect(parseLegacyRemoteCleanup({ removed: false })).toBeUndefined();
        expect(parseLegacyRemoteCleanup(null)).toBeUndefined();
    });
});
