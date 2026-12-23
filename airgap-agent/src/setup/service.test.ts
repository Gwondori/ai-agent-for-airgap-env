import { REMOTE_PROTOCOL_VERSION } from 'airgap-agent-common/remote';
import { describe, expect, it } from 'vitest';

import { compareVersions, needsRemoteInstall, parseBundledRemote, parseInventory } from './service';

describe('versions', () => {
    it('compares dotted numbers', () => {
        expect(compareVersions('0.0.2', '0.0.10')).toBeLessThan(0);
        expect(compareVersions('1.2', '1.2.0')).toBe(0);
        expect(compareVersions('2.0.0', '1.9.9')).toBeGreaterThan(0);
    });

    it('installs when missing or older', () => {
        const current = REMOTE_PROTOCOL_VERSION;
        expect(needsRemoteInstall(undefined, '0.0.3')).toBe(true);
        expect(needsRemoteInstall({ version: '0.0.2', protocolVersion: current }, '0.0.3')).toBe(true);
        expect(needsRemoteInstall({ version: '0.0.3', protocolVersion: current }, '0.0.3')).toBe(false);
        expect(needsRemoteInstall({ version: '0.0.4', protocolVersion: current }, '0.0.3')).toBe(false);
    });

    it('installs when the running remote extension speaks an older contract, even at the same version', () => {
        expect(needsRemoteInstall({ version: '0.0.3', protocolVersion: REMOTE_PROTOCOL_VERSION - 1 }, '0.0.3')).toBe(true);
    });
});

describe('parseInventory', () => {
    const inventory = { id: 'local.ai-agent-for-airgap-env-remote', version: '0.2.0', protocolVersion: 1, duplicates: [], legacy: [{ id: 'local.airlock-remote', version: '0.1.2' }], conflicts: [], official: [{ id: 'anthropic.claude-code', version: '2.1.357' }] };

    it('accepts a well-formed answer', () => {
        expect(parseInventory(inventory)).toEqual(inventory);
    });

    it('drops malformed list entries and fills missing lists', () => {
        expect(parseInventory({ ...inventory, duplicates: [{ id: 'x' }, 'y', { id: 'z', version: '1' }], conflicts: [1, 'airgapAgentRemote.ping'] })).toEqual({ ...inventory, duplicates: [{ id: 'z', version: '1' }], conflicts: ['airgapAgentRemote.ping'] });
        expect(parseInventory({ ...inventory, duplicates: undefined, legacy: undefined, conflicts: undefined, official: undefined })).toEqual({ ...inventory, duplicates: [], legacy: [], conflicts: [], official: [] });
    });

    it('rejects answers without an id, version or protocol', () => {
        expect(parseInventory({ version: '0.2.0', protocolVersion: 1 })).toBeUndefined();
        expect(parseInventory({ id: 'local.ai-agent-for-airgap-env-remote', version: '0.2.0' })).toBeUndefined();
        expect(parseInventory(undefined)).toBeUndefined();
    });
});

describe('parseBundledRemote', () => {
    it('needs both the version and the id', () => {
        expect(parseBundledRemote({ version: '0.2.0', id: 'local.ai-agent-for-airgap-env-remote' })).toEqual({ version: '0.2.0', id: 'local.ai-agent-for-airgap-env-remote' });
        expect(parseBundledRemote({ version: '0.2.0' })).toBeUndefined();
        expect(parseBundledRemote(null)).toBeUndefined();
    });
});
