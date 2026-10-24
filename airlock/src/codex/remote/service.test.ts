import { join } from 'node:path';

import { CODEX_PROTOCOL_VERSION } from 'airlock-common/codex';
import { describe, expect, it } from 'vitest';

import { archiveEntryName, cachePaths, downloadProgressText, entryMode, marketplaceDownloadUrl, parseExtensionId, supportsCodex } from './service';

const LINUX_X64 = { vsixTarget: 'linux-x64', binDir: 'linux-x86_64' };

describe('marketplace download', () => {
    it('splits the extension id', () => {
        expect(parseExtensionId('openai.chatgpt')).toEqual({ publisher: 'openai', name: 'chatgpt' });
        expect(parseExtensionId('noseparator')).toBeUndefined();
        expect(parseExtensionId('.x')).toBeUndefined();
    });

    it('builds the gallery address for the remote platform', () => {
        expect(marketplaceDownloadUrl('openai', 'chatgpt', '26.1007.21434', LINUX_X64)).toBe('https://marketplace.visualstudio.com/_apis/public/gallery/publishers/openai/vsextensions/chatgpt/26.1007.21434/vspackage?targetPlatform=linux-x64');
    });

    it('describes download progress', () => {
        expect(downloadProgressText(50 * 1024 * 1024, 100 * 1024 * 1024)).toBe('downloading 50 MB (50%)');
        expect(downloadProgressText(3 * 1024 * 1024, undefined)).toBe('downloading 3 MB');
    });
});

describe('bundle packing', () => {
    it('keeps only the remote platform bundle under its own directory', () => {
        expect(archiveEntryName('extension/bin/linux-x86_64/codex', LINUX_X64)).toBe('linux-x86_64/codex');
        expect(archiveEntryName('extension/bin/linux-x86_64/codex-resources/bwrap', LINUX_X64)).toBe('linux-x86_64/codex-resources/bwrap');
        expect(archiveEntryName('extension/bin/linux-x86_64/', LINUX_X64)).toBeUndefined();
        expect(archiveEntryName('extension/bin/linux-aarch64/codex', LINUX_X64)).toBeUndefined();
        expect(archiveEntryName('extension/out/extension.js', LINUX_X64)).toBeUndefined();
        expect(archiveEntryName('extension/bin/linux-x86_64/../../evil', LINUX_X64)).toBeUndefined();
    });

    it('carries unix permissions from the zip entry', () => {
        expect(entryMode((0o100755 << 16) >>> 0)).toBe(0o755);
        expect(entryMode((0o100555 << 16) >>> 0)).toBe(0o555);
        expect(entryMode(0)).toBe(0o644);
    });

    it('caches per extension version and platform', () => {
        const paths = cachePaths('/storage', '26.1007.21434', LINUX_X64);
        expect(paths.vsix).toBe(join('/storage', 'codex', '26.1007.21434', 'linux-x64.vsix'));
        expect(paths.archive).toBe(join('/storage', 'codex', '26.1007.21434', 'linux-x86_64.tar.gz'));
    });
});

describe('remote support', () => {
    it('requires the same codex protocol', () => {
        expect(supportsCodex({ version: '0.1.0', protocolVersion: 1, codexProtocolVersion: CODEX_PROTOCOL_VERSION })).toBe(true);
        expect(supportsCodex({ version: '0.0.4', protocolVersion: 1 })).toBe(false);
        expect(supportsCodex(undefined)).toBe(false);
    });
});
