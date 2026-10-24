import { describe, expect, it } from 'vitest';

import { codexLinkDirName, CODEX_PLACEHOLDER_PREFIX, parsePlaceholderHeader } from './service';

describe('codexLinkDirName', () => {
    it('sits next to the shadow directory', () => {
        expect(codexLinkDirName('f1c0e01ff8ded69a')).toBe('f1c0e01ff8ded69a.codex-links');
    });
});

describe('parsePlaceholderHeader', () => {
    it('reads the remote path written by the wrapper', () => {
        expect(parsePlaceholderHeader(`${CODEX_PLACEHOLDER_PREFIX} /home/u/proj/My Notes.md`)).toBe('/home/u/proj/My Notes.md');
        expect(parsePlaceholderHeader(`${CODEX_PLACEHOLDER_PREFIX} /etc/hosts`)).toBe('/etc/hosts');
    });

    it('ignores other first lines', () => {
        expect(parsePlaceholderHeader('#include <stdio.h>')).toBeUndefined();
        expect(parsePlaceholderHeader(`${CODEX_PLACEHOLDER_PREFIX} relative/path`)).toBeUndefined();
        expect(parsePlaceholderHeader(CODEX_PLACEHOLDER_PREFIX)).toBeUndefined();
    });
});
