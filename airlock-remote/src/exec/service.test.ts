import { EXEC_PROTOCOL_VERSION } from 'airlock-common/exec';
import { describe, expect, it } from 'vitest';

import { OutputBuffer, shellInvocation, validateRequest } from './service';

const VALID = { version: EXEC_PROTOCOL_VERSION, command: 'ls', cwd: '/home/user/proj', timeoutMs: 1000, maxOutputBytes: 1024 };

describe('shellInvocation', () => {
    it('uses the login shell when available', () => {
        expect(shellInvocation('ls', '/bin/bash')).toEqual({ file: '/bin/bash', args: ['-c', 'ls'] });
    });

    it('falls back to /bin/sh', () => {
        expect(shellInvocation('ls', undefined).file).toBe('/bin/sh');
        expect(shellInvocation('ls', '  ').file).toBe('/bin/sh');
    });
});

describe('validateRequest', () => {
    it('accepts a well formed request', () => {
        expect(validateRequest(VALID)).toEqual(VALID);
    });

    it('rejects malformed requests with a reason', () => {
        expect(validateRequest(null)).toBeTypeOf('string');
        expect(validateRequest({ ...VALID, version: 99 })).toContain('protocol version');
        expect(validateRequest({ ...VALID, command: ' ' })).toBe('command is empty');
        expect(validateRequest({ ...VALID, cwd: 'relative' })).toContain('absolute');
        expect(validateRequest({ ...VALID, timeoutMs: 0 })).toContain('positive');
    });
});

describe('OutputBuffer', () => {
    it('keeps everything under the limit', () => {
        const buffer = new OutputBuffer(10);
        buffer.append(Buffer.from('abc'));
        buffer.append(Buffer.from('def'));
        expect(buffer.text()).toBe('abcdef');
        expect(buffer.truncated).toBe(false);
    });

    it('drops bytes beyond the limit and records truncation', () => {
        const buffer = new OutputBuffer(4);
        buffer.append(Buffer.from('abc'));
        buffer.append(Buffer.from('def'));
        buffer.append(Buffer.from('ghi'));
        expect(buffer.text()).toBe('abcd');
        expect(buffer.truncated).toBe(true);
    });
});
