// VS Code 확장 번들 스크립트. 확장 패키지 디렉터리에서 실행한다 (npm run build).
// vscode 모듈은 런타임이 제공하므로 번들에서 제외한다.
// 진입점: 확장 본체(src/extension.ts)와, 있으면 제거 훅(src/uninstall.ts, package.json 의 vscode:uninstall). dist/ 아래 같은 이름으로 나온다.
import { existsSync } from 'node:fs';

import * as esbuild from 'esbuild';

const WATCH = process.argv.includes('--watch');
const ENTRY_POINTS = ['src/extension.ts', 'src/uninstall.ts'].filter((file) => existsSync(file));

const OPTIONS = {
    entryPoints: ENTRY_POINTS,
    bundle: true,
    outdir: 'dist',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    // ESM 판을 먼저 쓴다. jsonc-parser 의 UMD 판은 내부 require 를 감춰 번들에 들어가지 않는다.
    mainFields: ['module', 'main'],
    sourcemap: true,
    logLevel: 'info',
};

if (WATCH) {
    const context = await esbuild.context(OPTIONS);
    await context.watch();
} else {
    await esbuild.build(OPTIONS);
}
