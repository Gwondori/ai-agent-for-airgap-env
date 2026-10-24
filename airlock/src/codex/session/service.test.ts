import { describe, expect, it } from 'vitest';

import type { FolderRef } from '../../shadow/model';
import { planShadow } from '../../shadow/service';
import { buildCodexSessionMetadata, codexMetadataFileName, environmentIdFor, hasEndpoint } from './service';

const REMOTE: FolderRef = { scheme: 'vscode-remote', authority: 'ssh-remote+host', path: '/home/user/proj' };
const PLAN = planShadow(REMOTE);
const SHADOW = '/storage/shadows/abc';

describe('codex session metadata', () => {
    it('sits next to the shadow where airlock-codex-wrapper looks for it', () => {
        expect(codexMetadataFileName('f1c0e01ff8ded69a')).toBe('f1c0e01ff8ded69a.codex.json');
    });

    it('uses a valid Codex environment id', () => {
        const id = environmentIdFor(PLAN.dirName);
        expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(id).not.toBe('local');
    });

    it('starts pending without a token', () => {
        const metadata = buildCodexSessionMetadata(PLAN, SHADOW);
        expect(metadata).toEqual({ version: 1, shadowPath: SHADOW, remoteAuthority: 'ssh-remote+host', remotePath: '/home/user/proj', environmentId: environmentIdFor(PLAN.dirName), execServerUrl: '' });
        expect(hasEndpoint(metadata, PLAN, SHADOW)).toBe(false);
    });

    it('carries the forwarded exec-server address and token once ready', () => {
        const metadata = buildCodexSessionMetadata(PLAN, SHADOW, 'ws://localhost:51234', 'token');
        expect(metadata.execServerUrl).toBe('ws://localhost:51234');
        expect(metadata.authBearerToken).toBe('token');
        expect(hasEndpoint(metadata, PLAN, SHADOW)).toBe(true);
        expect(hasEndpoint(metadata, PLAN, '/other/shadow')).toBe(false);
        expect(hasEndpoint(null, PLAN, SHADOW)).toBe(false);
    });
});
