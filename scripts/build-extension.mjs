// VS Code extension bundle script. Run from the extension package directory (`npm run build`).
// The `vscode` module is provided by the runtime, so it is excluded from the bundle.
// Entry points: the extension itself (`src/extension.ts`) and, if present, the uninstall hook (`src/uninstall.ts`, `vscode:uninstall` in `package.json`). They are output under `dist/` with the same names.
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
    // Prefer the ESM build. The UMD build of `jsonc-parser` hides its internal `require`, so it would not be bundled.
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
