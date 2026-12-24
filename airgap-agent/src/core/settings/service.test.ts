import * as path from 'node:path';

import { describe, expect, it } from 'vitest';

import { editSettings, parseSettings, userDirFromGlobalStorage } from './service';

describe('user settings files', () => {
    it('finds the user settings folder from the global storage folder', () => {
        const userDir = path.join('/Users/me/Library/Application Support/Code', 'User');
        expect(userDirFromGlobalStorage(path.join(userDir, 'globalStorage', 'gwondori.ai-agent-for-airgap-env'))).toBe(userDir);
        expect(userDirFromGlobalStorage(path.join('/tmp', 'storage', 'gwondori.ai-agent-for-airgap-env'))).toBeUndefined();
    });

    it('parses JSONC objects only', () => {
        expect(parseSettings('{\n    // note\n    "a": 1,\n}')).toEqual({ a: 1 });
        expect(parseSettings('[1]')).toBeUndefined();
        expect(parseSettings('{ "a": ')).toBeUndefined();
    });

    it('edits entries and keeps comments and the line ending', () => {
        const text = '{\r\n    "a": 1,\r\n    "b": [1, 2],\r\n    // keep\r\n    "c": true\r\n}\r\n';
        const result = editSettings(text, [{ path: ['a'], value: undefined }, { path: ['b'], value: [2] }]);
        expect(parseSettings(result)).toEqual({ b: [2], c: true });
        expect(result).toContain('// keep');
        expect(result.replace(/\r\n/g, '')).not.toContain('\n');
    });
});
