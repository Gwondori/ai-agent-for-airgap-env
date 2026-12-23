import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CLAUDE_LOCATION_COMMAND, SET_MODIFIED_TIMES_COMMAND } from 'airgap-agent-common/claude-code';
import { CLEAN_LEGACY_REMOTE_DATA_COMMAND, LEGACY_REMOTE_DATA_COMMAND } from 'airgap-agent-common/legacy';
import { inventoryCommand, PING_COMMAND } from 'airgap-agent-common/remote';
import { describe, expect, it } from 'vitest';

import { findDuplicates, findLegacy, findOfficial } from './service';

const EXTENSIONS = [
    { id: 'local.ai-agent-for-airgap-env-remote', packageJSON: { name: 'ai-agent-for-airgap-env-remote', version: '0.2.0' } },
    { id: 'someone.ai-agent-for-airgap-env-remote', packageJSON: { name: 'ai-agent-for-airgap-env-remote', version: '0.1.0' } },
    { id: 'local.airlock-remote', packageJSON: { name: 'airlock-remote', version: '0.1.2' } },
    { id: 'ms-python.python', packageJSON: { name: 'python', version: '1.0.0' } },
    { id: 'other.ai-agent-for-airgap-env-remote', packageJSON: { name: 'ai-agent-for-airgap-env-remote' } },
    { id: 'Anthropic.claude-code', packageJSON: { name: 'claude-code', version: '2.1.357' } },
    { id: 'openai.chatgpt', packageJSON: { name: 'chatgpt', version: '26.1218.51550' } },
    { id: 'openai.codex-audio', packageJSON: { name: 'codex-audio', version: '26.1218.51550' } },
];

describe('findDuplicates', () => {
    it('lists other extensions with the same name and ignores itself and unrelated extensions', () => {
        expect(findDuplicates('Local.AI-Agent-For-Airgap-Env-Remote', EXTENSIONS)).toEqual([
            { id: 'someone.ai-agent-for-airgap-env-remote', version: '0.1.0' },
            { id: 'other.ai-agent-for-airgap-env-remote', version: '' },
        ]);
    });
});

describe('findLegacy', () => {
    it('lists the remote extension of the old Airlock', () => {
        expect(findLegacy(EXTENSIONS)).toEqual([{ id: 'local.airlock-remote', version: '0.1.2' }]);
    });
});

describe('findOfficial', () => {
    it('lists Claude Code and Codex whatever the case of their IDs', () => {
        expect(findOfficial(EXTENSIONS)).toEqual([
            { id: 'Anthropic.claude-code', version: '2.1.357' },
            { id: 'openai.chatgpt', version: '26.1218.51550' },
        ]);
    });

    it('returns nothing when neither is installed', () => {
        expect(findOfficial(EXTENSIONS.slice(0, 4))).toEqual([]);
    });
});

describe('package manifest', () => {
    it('declares the commands the local extension calls so that they activate the extension', () => {
        const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
        const commands: string[] = manifest.contributes.commands.map((command: { command: string }) => command.command);
        expect(commands).toContain(inventoryCommand(`${manifest.publisher}.${manifest.name}`));
        expect(commands).toContain(PING_COMMAND);
        expect(commands).toContain(CLAUDE_LOCATION_COMMAND);
        expect(commands).toContain(SET_MODIFIED_TIMES_COMMAND);
        expect(commands).toContain(LEGACY_REMOTE_DATA_COMMAND);
        expect(commands).toContain(CLEAN_LEGACY_REMOTE_DATA_COMMAND);
    });
});
