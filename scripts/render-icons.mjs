// Converts the extension icon source (`media/icon.svg`) to a PNG (`media/icon.png`) for the Marketplace and the Extensions view. Run from the repository root.
//
// Usage: `npm run icons`
// VS Code extension icons must be PNG and at least 128px. A 256px image is made for high-resolution screens.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Resvg } from '@resvg/resvg-js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = ['airgap-agent', 'airgap-agent-remote'];
const ICON_SIZE = 256;

for (const name of PACKAGES) {
    const media = join(ROOT, name, 'media');
    const png = new Resvg(readFileSync(join(media, 'icon.svg')), { fitTo: { mode: 'width', value: ICON_SIZE } }).render().asPng();
    writeFileSync(join(media, 'icon.png'), png);
    process.stdout.write(`rendered ${name}/media/icon.png (${ICON_SIZE}px, ${png.length} bytes)\n`);
}
