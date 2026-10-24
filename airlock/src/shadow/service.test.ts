import { describe, expect, it } from 'vitest';

import type { FolderRef } from './model';
import { buildWorkspaceConfig, decideAutoAttach, findRemoteRoot, isAutoAttachTarget, isUnderDirectory, parseAutoAttachMode, planShadow, safeFileName, shadowDirName, shadowDisplayName } from './service';

const REMOTE: FolderRef = { scheme: 'vscode-remote', authority: 'ssh-remote+host', path: '/home/user/proj' };
const SHADOW: FolderRef = { scheme: 'file', authority: '', path: '/Users/me/shadows/abc' };
const USERDATA_SHADOW: FolderRef = { scheme: 'vscode-userdata', authority: '', path: '/Users/me/shadows/abc' };
const CLAUDE_ID = 'anthropic.claude-code';
const CODEX_ID = 'openai.chatgpt';

describe('findRemoteRoot', () => {
    it('skips local folders and returns the first remote folder', () => {
        expect(findRemoteRoot([SHADOW, REMOTE])).toEqual(REMOTE);
        expect(findRemoteRoot([USERDATA_SHADOW, REMOTE])).toEqual(REMOTE);
    });

    it('returns undefined when every folder is local', () => {
        expect(findRemoteRoot([SHADOW, USERDATA_SHADOW])).toBeUndefined();
    });
});

describe('shadowDirName', () => {
    it('is deterministic and fixed length hex', () => {
        const name = shadowDirName(REMOTE.authority, REMOTE.path);
        expect(name).toBe(shadowDirName(REMOTE.authority, REMOTE.path));
        expect(name).toMatch(/^[0-9a-f]{16}$/);
    });

    it('differs when only the authority differs', () => {
        expect(shadowDirName('ssh-remote+a', REMOTE.path)).not.toBe(shadowDirName('ssh-remote+b', REMOTE.path));
    });
});

describe('shadowDisplayName', () => {
    it('uses the remote folder name', () => {
        expect(shadowDisplayName('/home/user/proj')).toBe('proj (Claude)');
    });

    it('falls back to the full path for the root directory', () => {
        expect(shadowDisplayName('/')).toBe('/ (Claude)');
    });
});

describe('safeFileName', () => {
    it('replaces characters that Windows rejects in file names', () => {
        expect(safeFileName('a:b*c?d|e')).toBe('a_b_c_d_e');
        expect(safeFileName('plain-name')).toBe('plain-name');
    });
});

describe('planShadow', () => {
    it('combines names and remote location', () => {
        const plan = planShadow(REMOTE);
        expect(plan.dirName).toBe(shadowDirName(REMOTE.authority, REMOTE.path));
        expect(plan.displayName).toBe('proj (Claude)');
        expect(plan.workspaceFileName).toBe('proj.code-workspace');
        expect(plan.remoteAuthority).toBe(REMOTE.authority);
        expect(plan.remotePath).toBe(REMOTE.path);
    });

    it('uses the directory name for the workspace file of the root directory', () => {
        const plan = planShadow({ ...REMOTE, path: '/' });
        expect(plan.workspaceFileName).toBe(`${plan.dirName}.code-workspace`);
    });
});

describe('buildWorkspaceConfig', () => {
    it('puts the shadow first and enables local execution for this workspace only', () => {
        const plan = planShadow(REMOTE);
        const config = buildWorkspaceConfig(plan, 'file:///shadow', [{ uri: 'vscode-remote://ssh-remote%2Bhost/home/user/proj' }], [CLAUDE_ID]);
        expect(config.folders).toEqual([{ name: 'proj (Claude)', uri: 'file:///shadow' }, { uri: 'vscode-remote://ssh-remote%2Bhost/home/user/proj' }]);
        expect(config.remoteAuthority).toBe('ssh-remote+host');
        expect(config.settings).toEqual({ 'remote.extensionKind': { [CLAUDE_ID]: ['ui'] }, 'terminal.integrated.cwd': '/home/user/proj' });
    });

    it('runs every given agent extension locally', () => {
        const config = buildWorkspaceConfig(planShadow(REMOTE), 'file:///shadow', [], [CLAUDE_ID, CODEX_ID]);
        expect(config.settings['remote.extensionKind']).toEqual({ [CLAUDE_ID]: ['ui'], [CODEX_ID]: ['ui'] });
    });
});

describe('auto attach', () => {
    it('parses the setting and falls back to ask', () => {
        expect(parseAutoAttachMode('always')).toBe('always');
        expect(parseAutoAttachMode('never')).toBe('never');
        expect(parseAutoAttachMode('bogus')).toBe('ask');
        expect(parseAutoAttachMode(undefined)).toBe('ask');
    });

    it('targets single-folder remote windows only', () => {
        expect(isAutoAttachTarget('ssh-remote', false, [REMOTE])).toBe(true);
        expect(isAutoAttachTarget(undefined, false, [REMOTE])).toBe(false);
        expect(isAutoAttachTarget('ssh-remote', true, [REMOTE])).toBe(false);
        expect(isAutoAttachTarget('ssh-remote', false, [REMOTE, { ...REMOTE, path: '/other' }])).toBe(false);
        expect(isAutoAttachTarget('ssh-remote', false, [SHADOW])).toBe(false);
        expect(isAutoAttachTarget('ssh-remote', false, [])).toBe(false);
    });

    it('asks by default and follows remembered choices', () => {
        expect(decideAutoAttach('ask', undefined, false)).toBe('ask');
        expect(decideAutoAttach('ask', 'always', false)).toBe('attach');
        expect(decideAutoAttach('ask', 'never', false)).toBe('none');
        expect(decideAutoAttach('always', undefined, false)).toBe('attach');
    });

    it('lets never win and skips the window reopened by detach', () => {
        expect(decideAutoAttach('never', 'always', false)).toBe('none');
        expect(decideAutoAttach('always', 'never', false)).toBe('none');
        expect(decideAutoAttach('always', 'always', true)).toBe('none');
    });
});

describe('isUnderDirectory', () => {
    it('accepts only strict descendants', () => {
        expect(isUnderDirectory('/root/workspaces/abc/proj.code-workspace', '/root/workspaces')).toBe(true);
        expect(isUnderDirectory('/root/workspaces', '/root/workspaces')).toBe(false);
        expect(isUnderDirectory('/root/other/proj.code-workspace', '/root/workspaces')).toBe(false);
        expect(isUnderDirectory('/root/workspaces-x/proj.code-workspace', '/root/workspaces')).toBe(false);
    });
});
