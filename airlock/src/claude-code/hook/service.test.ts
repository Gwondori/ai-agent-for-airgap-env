import { describe, expect, it } from 'vitest';

import { buildHookSettings, extractLinkedPaths, HOOK_TIMEOUT_SECONDS, MAX_LINKS_PER_MESSAGE, parseEditPreviewMode, PRE_TOOL_USE_PATH, shouldPreviewEdit, STOP_PATH } from './service';

const ROOT = '/home/user/proj';

describe('buildHookSettings', () => {
    it('registers the edit preview and link prefetch HTTP hooks with the hook token', () => {
        const hooks = buildHookSettings('http://127.0.0.1:5000', 'secret');
        expect(hooks.PreToolUse).toEqual([{ matcher: 'mcp__airlock__(Edit|Write)', hooks: [{ type: 'http', url: `http://127.0.0.1:5000${PRE_TOOL_USE_PATH}`, headers: { Authorization: 'Bearer secret' }, timeout: HOOK_TIMEOUT_SECONDS }] }]);
        expect(hooks.Stop[0].matcher).toBeUndefined();
        expect(hooks.Stop[0].hooks[0].url).toBe(`http://127.0.0.1:5000${STOP_PATH}`);
    });
});

describe('edit preview mode', () => {
    it('parses the setting and falls back to whenAsked', () => {
        expect(parseEditPreviewMode('always')).toBe('always');
        expect(parseEditPreviewMode('bogus')).toBe('whenAsked');
    });

    it('previews unless the permission mode never asks for approval', () => {
        expect(shouldPreviewEdit('whenAsked', 'default')).toBe(true);
        expect(shouldPreviewEdit('whenAsked', undefined)).toBe(true);
        expect(shouldPreviewEdit('whenAsked', 'acceptEdits')).toBe(true);
        expect(shouldPreviewEdit('whenAsked', 'auto')).toBe(true);
        expect(shouldPreviewEdit('whenAsked', 'bypassPermissions')).toBe(false);
        expect(shouldPreviewEdit('always', 'bypassPermissions')).toBe(true);
        expect(shouldPreviewEdit('never', 'default')).toBe(false);
    });
});

describe('extractLinkedPaths', () => {
    it('resolves relative links and strips line and heading suffixes', () => {
        const text = 'See [README](README.md#L25-L51), [main](src/main.c:10), [doc](docs/a%20b.md#setup) and [abs](/home/user/proj/lib/x.h).';
        expect(extractLinkedPaths(text, ROOT)).toEqual(['/home/user/proj/README.md', '/home/user/proj/src/main.c', '/home/user/proj/docs/a b.md', '/home/user/proj/lib/x.h']);
    });

    it('drops URLs, anchors, drive paths, duplicates and paths outside the project', () => {
        const text = '[web](https://example.com) [anchor](#top) [win](C:/x.c) [etc](/etc/hosts) [up](../other.c) [again](README.md) [dup](./README.md)';
        expect(extractLinkedPaths(text, ROOT)).toEqual(['/home/user/proj/README.md']);
    });

    it('accepts angle bracket targets and limits the number of links', () => {
        expect(extractLinkedPaths('[x](<src/a.c>)', ROOT)).toEqual(['/home/user/proj/src/a.c']);
        const many = Array.from({ length: MAX_LINKS_PER_MESSAGE + 5 }, (_, index) => `[f](f${index}.c)`).join(' ');
        expect(extractLinkedPaths(many, ROOT)).toHaveLength(MAX_LINKS_PER_MESSAGE);
    });
});
