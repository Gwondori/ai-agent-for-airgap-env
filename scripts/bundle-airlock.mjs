// airlock.vsix 하나에 wrapper 실행 파일 두 개(Claude Code 용 airlock-wrapper, Codex 용 airlock-codex-wrapper)와
// airlock-remote.vsix 를 함께 넣어 패키징한다. 저장소 루트에서 실행한다.
//
// 사용법: node scripts/bundle-airlock.mjs [--wrapper <Claude Code wrapper>] [--codex-wrapper <Codex wrapper>] [--target <vsce target, 예: win32-x64>]
// - 기본 wrapper 는 현재 OS 용 cargo 빌드 결과(각 크레이트의 target/release)이고, 기본 target 은 현재 OS·아키텍처다.
// - wrapper 가 OS 별 실행 파일이므로 airlock.vsix 는 로컬 OS 별 패키지가 된다. airlock-remote.vsix 는 플랫폼과 무관하다.
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AIRLOCK = join(ROOT, 'airlock');
const REMOTE = join(ROOT, 'airlock-remote');
const WINDOWS = 'win32';

function option(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function run(command, cwd) {
    execSync(command, { cwd, stdio: 'inherit' });
}

const target = option('target', `${process.platform}-${process.arch}`);
const targetPlatform = target.split('-')[0];
const executable = (stem, platform) => (platform === WINDOWS ? `${stem}.exe` : stem);
/** 패키지에 넣을 wrapper: 크레이트 디렉터리, 실행 파일 이름, 경로를 지정하는 옵션. */
const WRAPPERS = [
    { crate: 'airlock-claude-code-wrapper', stem: 'airlock-wrapper', option: 'wrapper' },
    { crate: 'airlock-codex-wrapper', stem: 'airlock-codex-wrapper', option: 'codex-wrapper' },
].map((item) => ({ ...item, name: executable(item.stem, targetPlatform), source: resolve(option(item.option, join(ROOT, item.crate, 'target', 'release', executable(item.stem, process.platform)))) }));

// MIT 라이선스는 배포본에 고지를 포함해야 하므로 루트 LICENSE 를 두 확장 패키지에 복사한다. 복사본은 git 에 올리지 않는다.
for (const dir of [AIRLOCK, REMOTE]) {
    copyFileSync(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'));
}

run('npm run package -w airlock-remote', ROOT);

// 패키지에 넣을 파일은 매번 새로 만든다. 이전 target 의 wrapper 가 섞이지 않게 한다.
for (const dir of ['bin', 'resources']) {
    rmSync(join(AIRLOCK, dir), { recursive: true, force: true });
    mkdirSync(join(AIRLOCK, dir), { recursive: true });
}
for (const wrapper of WRAPPERS) {
    copyFileSync(wrapper.source, join(AIRLOCK, 'bin', wrapper.name));
}
copyFileSync(join(REMOTE, 'airlock-remote.vsix'), join(AIRLOCK, 'resources', 'airlock-remote.vsix'));
const remoteManifest = JSON.parse(readFileSync(join(REMOTE, 'package.json'), 'utf8'));
const remoteVersion = remoteManifest.version;
// id 는 airlock 이 확장 ID 별 상태 확인 명령(<id>.inventory)을 부르는 데 쓴다.
writeFileSync(join(AIRLOCK, 'resources', 'airlock-remote.json'), `${JSON.stringify({ version: remoteVersion, id: `${remoteManifest.publisher}.${remoteManifest.name}` }, null, 4)}\n`);

run('npm run build', AIRLOCK);
run(`npx vsce package --no-dependencies --skip-license --allow-missing-repository --target ${target} --out airlock.vsix`, AIRLOCK);
process.stdout.write(`bundled airlock.vsix target=${target} wrappers=${WRAPPERS.map((wrapper) => wrapper.source).join(',')} airlock-remote=${remoteVersion}\n`);
