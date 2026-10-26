import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { inventoryCommand } from 'airlock-common/remote';
import { describe, expect, it } from 'vitest';

import { findDuplicates } from './service';

describe('findDuplicates', () => {
    it('lists other extensions named airlock-remote and ignores itself and unrelated extensions', () => {
        const extensions = [
            { id: 'local.airlock-remote', packageJSON: { name: 'airlock-remote', version: '0.1.1' } },
            { id: 'gwondori.airlock-remote', packageJSON: { name: 'airlock-remote', version: '0.0.4' } },
            { id: 'ms-python.python', packageJSON: { name: 'python', version: '1.0.0' } },
            { id: 'other.airlock-remote', packageJSON: { name: 'airlock-remote' } },
        ];
        expect(findDuplicates('Local.Airlock-Remote', extensions)).toEqual([
            { id: 'gwondori.airlock-remote', version: '0.0.4' },
            { id: 'other.airlock-remote', version: '' },
        ]);
    });
});

describe('package manifest', () => {
    it('declares the per-id inventory command so that it activates the extension', () => {
        const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
        const commands: string[] = manifest.contributes.commands.map((command: { command: string }) => command.command);
        expect(commands).toContain(inventoryCommand(`${manifest.publisher}.${manifest.name}`));
    });
});
