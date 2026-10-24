#!/bin/sh
# Windows x64 배포 묶음을 크로스 빌드로 만든다: airlock.vsix(airlock-wrapper.exe, airlock-codex-wrapper.exe, airlock-remote.vsix 포함), 설치 안내.
# airlock-remote.vsix 도 따로 넣는다. airlock 이 원격에 자동 설치하지 못할 때 직접 설치하는 용도다.
#
# 사용법: scripts/package-windows.sh
# 결과: release/win32-x64/ 와 release/airlock-win32-x64.zip (scripts/package-all.sh 와 같은 이름)
# 전제: rustup target x86_64-pc-windows-gnu, mingw-w64(x86_64-w64-mingw32-gcc), 루트에서 npm install 완료
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="x86_64-pc-windows-gnu"
OUT="$ROOT/release/win32-x64"
ZIP="$ROOT/release/airlock-win32-x64.zip"

for CRATE in airlock-claude-code-wrapper airlock-codex-wrapper; do
    cargo test --manifest-path "$ROOT/$CRATE/Cargo.toml"
    cargo build --release --target "$TARGET" --manifest-path "$ROOT/$CRATE/Cargo.toml"
done
(cd "$ROOT" && npm run typecheck && npm test)
node "$ROOT/scripts/bundle-airlock.mjs" --wrapper "$ROOT/airlock-claude-code-wrapper/target/$TARGET/release/airlock-wrapper.exe" --codex-wrapper "$ROOT/airlock-codex-wrapper/target/$TARGET/release/airlock-codex-wrapper.exe" --target win32-x64

rm -rf "$OUT" "$ZIP"
mkdir -p "$OUT"
cp "$ROOT/airlock/airlock.vsix" "$ROOT/airlock-remote/airlock-remote.vsix" "$OUT/"
cp "$ROOT/docs/install-windows.md" "$OUT/INSTALL.md"
(cd "$ROOT/release" && zip -qr "$ZIP" win32-x64)
echo "packaged: $OUT"
ls -l "$OUT" "$ZIP"
