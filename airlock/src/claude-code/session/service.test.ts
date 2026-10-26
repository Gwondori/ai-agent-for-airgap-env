import { describe, expect, it } from 'vitest';

import type { FolderRef } from '../../shadow/model';
import { planShadow } from '../../shadow/service';
import { BUILTIN_TOOL_ALLOWLIST, buildProjectInstructions, buildProjectSettings, buildSessionMetadata, LOCAL_TOOLS, mcpConfigFileName, sessionMetadataFileName } from './service';

const REMOTE: FolderRef = { scheme: 'vscode-remote', authority: 'ssh-remote+host', path: '/home/user/proj' };

describe('session metadata', () => {
    it('is stored next to the shadow directory', () => {
        expect(sessionMetadataFileName('f1c0e01ff8ded69a')).toBe('f1c0e01ff8ded69a.json');
        expect(mcpConfigFileName('f1c0e01ff8ded69a')).toBe('f1c0e01ff8ded69a.mcp.json');
    });

    it('carries the wrapper contract fields', () => {
        const metadata = buildSessionMetadata(planShadow(REMOTE), '/storage/shadows/abc', ['/home/user/proj'], '/storage/shadows/abc.mcp.json');
        expect(metadata.mcpConfigPath).toBe('/storage/shadows/abc.mcp.json');
        expect(metadata.version).toBe(1);
        expect(metadata.shadowPath).toBe('/storage/shadows/abc');
        expect(metadata.remoteAuthority).toBe('ssh-remote+host');
        expect(metadata.remotePath).toBe('/home/user/proj');
        expect(metadata.dropAddDirs).toEqual(['/home/user/proj']);
        expect(metadata.disallowedTools).toEqual([...LOCAL_TOOLS]);
        expect(metadata.builtinTools).toEqual([...BUILTIN_TOOL_ALLOWLIST]);
        expect(metadata.appendSystemPrompt).toBeUndefined();
    });

    it('never allows a tool that is also on the local deny list', () => {
        expect(BUILTIN_TOOL_ALLOWLIST.filter((tool) => LOCAL_TOOLS.includes(tool))).toEqual([]);
    });
});

describe('buildProjectInstructions', () => {
    it('tells Claude where the remote project is', () => {
        const text = buildProjectInstructions(planShadow(REMOTE));
        expect(text).toContain('ssh-remote+host');
        expect(text).toContain('/home/user/proj');
        expect(text).toContain('Do not offer to run commands or open files locally.');
        expect(text.endsWith('\n')).toBe(true);
    });

    it('names every proxy tool', () => {
        const text = buildProjectInstructions(planShadow(REMOTE));
        for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash']) {
            expect(text).toContain(`mcp__airlock__${tool}`);
        }
    });
});

describe('buildProjectSettings', () => {
    it('denies every local tool and approves the project Airlock MCP server so sessions that bypass the wrapper stay usable', () => {
        expect(buildProjectSettings('airlock')).toEqual({ permissions: { deny: [...LOCAL_TOOLS] }, enabledMcpjsonServers: ['airlock'] });
    });

    it('adds airlock HTTP hooks next to the deny rules', () => {
        const hooks = { Stop: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:1/hook/stop', headers: {}, timeout: 5 }] }] };
        expect(buildProjectSettings('airlock', hooks)).toEqual({ permissions: { deny: [...LOCAL_TOOLS] }, enabledMcpjsonServers: ['airlock'], hooks });
    });
});
