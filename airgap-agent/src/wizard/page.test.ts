import { describe, expect, it } from 'vitest';

import { renderWizardPage } from './page';

function scriptOf(html: string, nonce: string): string {
    const open = `<script nonce="${nonce}">`;
    const start = html.indexOf(open) + open.length;
    return html.slice(start, html.indexOf('</script>', start));
}

describe('renderWizardPage', () => {
    it('allows only its own nonce-tagged script and style', () => {
        const html = renderWizardPage('abc123');
        expect(html).toContain("default-src 'none'; style-src 'nonce-abc123'; script-src 'nonce-abc123';");
        expect(html).toContain('<style nonce="abc123">');
        expect(html).toContain('<script nonce="abc123">');
        expect(html).not.toContain('innerHTML');
        expect(html).not.toMatch(/\son[a-z]+=/);
    });

    it('ships a script that parses', () => {
        const script = scriptOf(renderWizardPage('n'), 'n');
        expect(script.length).toBeGreaterThan(0);
        expect(() => new Function(script)).not.toThrow();
    });
});
