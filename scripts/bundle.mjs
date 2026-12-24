// Packages the remote extension VSIX together with the local extension into a single package. Run from the repository root (`npm run package`).
//
// The local extension installs and updates the remote extension from this VSIX in a remote window. Both extensions are TypeScript only, so one platform-independent package is produced.
// The outputs are `airgap-agent/<name>.vsix` and `release/<name>-<version>.vsix`.
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL = join(ROOT, 'airgap-agent');
const REMOTE = join(ROOT, 'airgap-agent-remote');
const RELEASE = join(ROOT, 'release');
/** File name of the remote extension inside the local extension. Must match the name in `airgap-agent/src/setup/controller.ts`. */
const RESOURCES = join(LOCAL, 'resources');
const BUNDLED_REMOTE_VSIX = 'remote.vsix';
const BUNDLED_REMOTE_INFO = 'remote.json';

function run(command, cwd) {
    execSync(command, { cwd, stdio: 'inherit' });
}

function manifest(dir) {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

// The MIT license requires the notice to be included in the distribution, so the root LICENSE is copied into both extension packages. The copies are not committed to git.
for (const dir of [LOCAL, REMOTE]) {
    copyFileSync(join(ROOT, 'LICENSE'), join(dir, 'LICENSE'));
}

run('npm run package -w airgap-agent-remote', ROOT);
const remote = manifest(REMOTE);
const local = manifest(LOCAL);

// Files to put in the package are created fresh every time.
rmSync(RESOURCES, { recursive: true, force: true });
mkdirSync(RESOURCES, { recursive: true });
copyFileSync(join(REMOTE, `${remote.name}.vsix`), join(RESOURCES, BUNDLED_REMOTE_VSIX));
// `id` is used by the local extension to call the per-extension-ID status command (`<id>.inventory`).
writeFileSync(join(RESOURCES, BUNDLED_REMOTE_INFO), `${JSON.stringify({ version: remote.version, id: `${remote.publisher}.${remote.name}` }, null, 4)}\n`);

run('npm run build', LOCAL);
run(`npx vsce package --no-dependencies --skip-license --allow-missing-repository --out ${local.name}.vsix`, LOCAL);
mkdirSync(RELEASE, { recursive: true });
const released = join(RELEASE, `${local.name}-${local.version}.vsix`);
copyFileSync(join(LOCAL, `${local.name}.vsix`), released);
process.stdout.write(`bundled ${released} (remote ${remote.publisher}.${remote.name} ${remote.version})\n`);
