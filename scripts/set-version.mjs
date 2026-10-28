// 저장소의 릴리스 버전을 한 번에 맞춘다. 저장소 루트에서 실행한다.
//
// 사용법: npm run set-version -- 0.1.3   (인자 없이 실행하면 현재 버전만 보여준다)
// 버전은 확장 manifest 2개, wrapper 의 Cargo.toml·Cargo.lock 4개, 루트 package-lock.json 에 박혀 있다.
// airlock-common 은 패키징되지 않는 내부 패키지라 대상에서 뺀다.
// airlock.vsix 의 resources/airlock-remote.json 은 scripts/bundle-airlock.mjs 가 manifest 에서 읽어 만들므로 손대지 않는다.
// Cargo.lock 은 자기 패키지 항목만 바꾼다. cargo 를 실행하지 않으므로 lock 형식이 함께 올라가지 않는다.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * 버전이 박힌 위치. pattern 의 두 번째 그룹이 버전 문자열이고, 파일 안에서 정확히 한 번만 맞아야 한다.
 * 한 번이 아니면 파일 구조가 바뀐 것이므로 아무것도 고치지 않고 멈춘다.
 */
const TARGETS = [
    { label: 'airlock', file: 'airlock/package.json', pattern: /("version":\s*")([^"]+)(")/ },
    { label: 'airlock-remote', file: 'airlock-remote/package.json', pattern: /("version":\s*")([^"]+)(")/ },
    { label: 'airlock-wrapper', file: 'airlock-claude-code-wrapper/Cargo.toml', pattern: /(\[package\][\s\S]*?\nversion = ")([^"]+)(")/ },
    { label: 'airlock-wrapper (lock)', file: 'airlock-claude-code-wrapper/Cargo.lock', pattern: /(\[\[package\]\]\nname = "airlock-wrapper"\nversion = ")([^"]+)(")/ },
    { label: 'airlock-codex-wrapper', file: 'airlock-codex-wrapper/Cargo.toml', pattern: /(\[package\][\s\S]*?\nversion = ")([^"]+)(")/ },
    { label: 'airlock-codex-wrapper (lock)', file: 'airlock-codex-wrapper/Cargo.lock', pattern: /(\[\[package\]\]\nname = "airlock-codex-wrapper"\nversion = ")([^"]+)(")/ },
    { label: 'airlock (npm lock)', file: 'package-lock.json', pattern: /("airlock":\s*\{\s*"version":\s*")([^"]+)(")/ },
    { label: 'airlock-remote (npm lock)', file: 'package-lock.json', pattern: /("airlock-remote":\s*\{\s*"version":\s*")([^"]+)(")/ },
];

/** 대상 파일을 읽어 버전 부분을 찾는다. 맞는 곳이 하나가 아니면 오류를 낸다. */
function readTarget(target) {
    const path = join(ROOT, target.file);
    const text = readFileSync(path, 'utf8');
    const hits = text.match(new RegExp(target.pattern.source, `${target.pattern.flags}g`)) ?? [];
    if (hits.length !== 1) {
        fail(`${target.file}: ${target.label} 버전을 ${hits.length}곳에서 찾았다 (1곳이어야 한다)`);
    }
    return { path, text, current: target.pattern.exec(text)[2] };
}

/** 메시지를 표준 오류로 내고 종료한다. */
function fail(message) {
    process.stderr.write(`set-version: ${message}\n`);
    process.exit(1);
}

function report(label, file, text) {
    process.stdout.write(`${label.padEnd(28)} ${file.padEnd(38)} ${text}\n`);
}

const [input, ...rest] = process.argv.slice(2);
if (rest.length > 0) {
    fail(`인자가 너무 많다: ${rest.join(' ')}`);
}
// 인자가 없으면 현재 버전만 보여준다. 어디에 박혀 있는지 확인하는 용도다.
if (input === undefined) {
    for (const target of TARGETS) {
        report(target.label, target.file, readTarget(target).current);
    }
    process.exit(0);
}
if (!VERSION_PATTERN.test(input)) {
    fail(`버전 형식이 아니다: ${input} (<major>.<minor>.<patch> 형식)`);
}

// 한 곳이라도 고칠 수 없으면 파일을 쓰기 전에 멈추도록, 먼저 전부 읽어 확인한다.
const plans = TARGETS.map((target) => ({ target, ...readTarget(target) }));
let changed = 0;
for (const plan of plans) {
    if (plan.current === input) {
        report(plan.target.label, plan.target.file, `${input} (그대로)`);
        continue;
    }
    // 같은 파일을 두 번 고치는 경우(package-lock.json)가 있으므로 디스크에서 다시 읽는다.
    const text = readFileSync(plan.path, 'utf8');
    writeFileSync(plan.path, text.replace(plan.target.pattern, `$1${input}$3`));
    report(plan.target.label, plan.target.file, `${plan.current} -> ${input}`);
    changed += 1;
}
if (changed === 0) {
    process.stdout.write('바뀐 파일 없음\n');
    process.exit(0);
}
process.stdout.write(`${changed}곳을 ${input} 로 바꿨다. npm run build 와 scripts/package-all.sh 로 다시 묶어야 배포물에 반영된다.\n`);
