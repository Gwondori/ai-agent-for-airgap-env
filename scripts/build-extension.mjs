// VS Code 확장 번들 스크립트. 확장 패키지 디렉터리에서 실행한다 (npm run build).
// vscode 모듈은 런타임이 제공하므로 번들에서 제외한다.
import * as esbuild from 'esbuild';

const WATCH = process.argv.includes('--watch');

const OPTIONS = {
    entryPoints: ['src/extension.ts'],
    bundle: true,
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['vscode'],
    sourcemap: true,
    logLevel: 'info',
};

if (WATCH) {
    const context = await esbuild.context(OPTIONS);
    await context.watch();
} else {
    await esbuild.build(OPTIONS);
}
