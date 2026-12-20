import { describe, expect, it } from 'vitest';

import { hostLabel, sameRemoteFolder, sameRemoteHost } from './remote';

function hex(text: string): string {
    return Buffer.from(text, 'utf8').toString('hex');
}

describe('hostLabel', () => {
    it('shows the SSH host alias', () => {
        expect(hostLabel('ssh-remote+cm3588-local')).toBe('cm3588-local');
        expect(hostLabel('ssh-remote+192.168.71.200')).toBe('192.168.71.200');
    });

    it('decodes hosts that Remote-SSH wrote as hex JSON', () => {
        expect(hostLabel(`ssh-remote+${hex('{"hostName":"build.example","user":"dev","port":2222}')}`)).toBe('dev@build.example');
        expect(hostLabel(`ssh-remote+${hex('{"hostName":"build.example"}')}`)).toBe('build.example');
    });

    it('keeps names that only look like hex', () => {
        expect(hostLabel('ssh-remote+cafe')).toBe('cafe');
        expect(hostLabel('ssh-remote+abc')).toBe('abc');
    });

    it('marks other remote kinds', () => {
        expect(hostLabel('wsl+Ubuntu')).toBe('Ubuntu (wsl)');
        expect(hostLabel('plain')).toBe('plain');
    });
});

describe('sameRemoteHost', () => {
    it('compares connection names without case and ignores the path', () => {
        expect(sameRemoteHost({ authority: 'ssh-remote+Host', path: '/a' }, { authority: 'ssh-remote+host', path: '/b' })).toBe(true);
        expect(sameRemoteHost({ authority: 'ssh-remote+host', path: '/a' }, { authority: 'ssh-remote+other', path: '/a' })).toBe(false);
    });
});

describe('sameRemoteFolder', () => {
    it('ignores the case of the connection name only', () => {
        expect(sameRemoteFolder({ authority: 'ssh-remote+Host', path: '/a' }, { authority: 'ssh-remote+host', path: '/a' })).toBe(true);
        expect(sameRemoteFolder({ authority: 'ssh-remote+host', path: '/a' }, { authority: 'ssh-remote+host', path: '/A' })).toBe(false);
        expect(sameRemoteFolder({ authority: 'ssh-remote+a', path: '/p' }, { authority: 'ssh-remote+b', path: '/p' })).toBe(false);
    });
});
