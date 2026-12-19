// 확장 아이콘 원본(media/icon.svg)을 마켓플레이스·확장 보기용 PNG(media/icon.png)로 변환한다. 저장소 루트에서 실행한다.
//
// 사용법: npm run icons
// VS Code 확장 아이콘은 PNG 만 허용되며 최소 128px 이다. 고해상도 화면을 위해 256px 로 만든다.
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
