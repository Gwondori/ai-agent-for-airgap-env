// Sets the release version of the repository in one go. Run from the repository root.
//
// Usage: `npm run set-version -- 0.1.3` (without arguments it only shows the current version)
// The version is embedded in the 2 extension manifests and in the root `package-lock.json` (2 places).
// `airgap-agent-common` is an internal package that is not packaged, so it is excluded.
// `resources/remote.json` of the local extension package is created by `scripts/bundle.mjs` from the manifest, so it is left alone.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Locations where the version is embedded. The second group of `pattern` is the version string, and it must match exactly once in the file.
 * If it does not match exactly once, the file structure has changed, so it stops without changing anything.
 */
const TARGETS = [
    { label: 'airgap-agent', file: 'airgap-agent/package.json', pattern: /("version":\s*")([^"]+)(")/ },
    { label: 'airgap-agent-remote', file: 'airgap-agent-remote/package.json', pattern: /("version":\s*")([^"]+)(")/ },
    { label: 'airgap-agent (npm lock)', file: 'package-lock.json', pattern: /("airgap-agent":\s*\{\s*"name":\s*"[^"]+",\s*"version":\s*")([^"]+)(")/ },
    { label: 'airgap-agent-remote (npm lock)', file: 'package-lock.json', pattern: /("airgap-agent-remote":\s*\{\s*"name":\s*"[^"]+",\s*"version":\s*")([^"]+)(")/ },
];

/** Reads the target file and finds the version part. Throws an error if it does not match exactly once. */
function readTarget(target) {
    const path = join(ROOT, target.file);
    const text = readFileSync(path, 'utf8');
    const hits = text.match(new RegExp(target.pattern.source, `${target.pattern.flags}g`)) ?? [];
    if (hits.length !== 1) {
        fail(`${target.file}: found ${target.label} version in ${hits.length} places (expected exactly 1)`);
    }
    return { path, text, current: target.pattern.exec(text)[2] };
}

/** Writes the message to standard error and exits. */
function fail(message) {
    process.stderr.write(`set-version: ${message}\n`);
    process.exit(1);
}

function report(label, file, text) {
    process.stdout.write(`${label.padEnd(32)} ${file.padEnd(34)} ${text}\n`);
}

const [input, ...rest] = process.argv.slice(2);
if (rest.length > 0) {
    fail(`too many arguments: ${rest.join(' ')}`);
}
// Without arguments it only shows the current version. This is for checking where it is embedded.
if (input === undefined) {
    for (const target of TARGETS) {
        report(target.label, target.file, readTarget(target).current);
    }
    process.exit(0);
}
if (!VERSION_PATTERN.test(input)) {
    fail(`not a version: ${input} (expected <major>.<minor>.<patch>)`);
}

// Everything is read and checked first, so that it stops before writing any file if even one place cannot be changed.
const plans = TARGETS.map((target) => ({ target, ...readTarget(target) }));
let changed = 0;
for (const plan of plans) {
    if (plan.current === input) {
        report(plan.target.label, plan.target.file, `${input} (unchanged)`);
        continue;
    }
    // The same file may be changed twice (`package-lock.json`), so it is read again from disk.
    const text = readFileSync(plan.path, 'utf8');
    writeFileSync(plan.path, text.replace(plan.target.pattern, `$1${input}$3`));
    report(plan.target.label, plan.target.file, `${plan.current} -> ${input}`);
    changed += 1;
}
if (changed === 0) {
    process.stdout.write('no files changed\n');
    process.exit(0);
}
process.stdout.write(`changed ${changed} places to ${input}. Run npm run package again to include it in the release package.\n`);
