import { describe, expect, it } from 'vitest';

import { cliRelativePath } from './cli';

describe('Codex CLI location', () => {
    it('maps the platform to the bundled binary folder', () => {
        expect(cliRelativePath('linux', 'x64')).toBe('bin/linux-x86_64/codex');
        expect(cliRelativePath('linux', 'arm64')).toBe('bin/linux-aarch64/codex');
        expect(cliRelativePath('darwin', 'arm64')).toBe('bin/macos-aarch64/codex');
        expect(cliRelativePath('win32', 'x64')).toBe('bin/windows-x86_64/codex.exe');
        expect(cliRelativePath('linux', 'ia32')).toBeUndefined();
        expect(cliRelativePath('plan9', 'x64')).toBeUndefined();
    });
});
