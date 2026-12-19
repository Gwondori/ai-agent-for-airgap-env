// 로컬 확장 패키지 하나에 원격 확장 VSIX 를 함께 넣어 패키징한다. 저장소 루트에서 실행한다 (npm run package).
//
// 로컬 확장은 원격 창에서 이 VSIX 로 원격 확장을 설치·업데이트한다. 두 확장 모두 TypeScript 뿐이라 플랫폼과 무관한 패키지 하나가 나온다.
// 결과물은 airgap-agent/<이름>.vsix 와 release/<이름>-<버전>.vsix 다.
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = join(ROOT, 'airgap-agent');
const REMOTE = join(ROOT, 'airgap-agent-remote');
const RELEASE = join(ROOT, 'release');
/** 로컬 확장 안의 원격 확장 파일 이름. airgap-agent/src/setup/controller.ts 의 이름과 같아야 한다. */
const RESOURCES = join(LOCAL, 'resources');
const BUNDLED_REMOTE_VSIX = 'remote.vsix';
const BUNDLED_REMOTE_INFO = 'remote.json';

function run(command, cwd) {
    execSync(command, { cwd, stdio: 'inherit' });
}

function manifest(dir) {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

// MIT 라이선스는 배포본에 고지를 포함해야 하므로 루트 LICENSE 를 두 확장 패키지에 복사한다. 복사본은 git 에 올리지 않는다.
for (const dir of [LOCAL, REMOTE]) {
    copyFileSync(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'));
}

run('npm run package -w airgap-agent-remote', ROOT);
const remote = manifest(REMOTE);
const local = manifest(LOCAL);

// 패키지에 넣을 파일은 매번 새로 만든다.
rmSync(RESOURCES, { recursive: true, force: true });
mkdirSync(RESOURCES, { recursive: true });
copyFileSync(join(REMOTE, `${remote.name}.vsix`), join(RESOURCES, BUNDLED_REMOTE_VSIX));
// id 는 로컬 확장이 확장 ID 별 상태 확인 명령(<id>.inventory)을 부르는 데 쓴다.
writeFileSync(join(RESOURCES, BUNDLED_REMOTE_INFO), `${JSON.stringify({ version: remote.version, id: `${remote.publisher}.${remote.name}` }, null, 4)}\n`);

run('npm run build', LOCAL);
run(`npx vsce package --no-dependencies --skip-license --allow-missing-repository --out ${local.name}.vsix`, LOCAL);
mkdirSync(RELEASE, { recursive: true });
const released = join(RELEASE, `${local.name}-${local.version}.vsix`);
copyFileSync(join(LOCAL, `${local.name}.vsix`), released);
process.stdout.write(`bundled ${released} (remote ${remote.publisher}.${remote.name} ${remote.version})\n`);
