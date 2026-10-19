#!/bin/sh
# Windows x64 배포 묶음을 만든다: airlock-wrapper.exe(크로스 빌드), airlock.vsix, airlock-remote.vsix, 설치 스크립트와 안내.
#
# 사용법: scripts/package-windows.sh
# 결과: release/windows-x64/ 와 release/airlock-windows-x64.zip
# 전제: rustup target x86_64-pc-windows-gnu, mingw-w64(x86_64-w64-mingw32-gcc), 루트에서 npm install 완료
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="x86_64-pc-windows-gnu"
OUT="$ROOT/release/windows-x64"
ZIP="$ROOT/release/airlock-windows-x64.zip"

cargo test --manifest-path "$ROOT/airlock-wrapper/Cargo.toml"
cargo build --release --target "$TARGET" --manifest-path "$ROOT/airlock-wrapper/Cargo.toml"
(cd "$ROOT" && npm run typecheck && npm test && npm run package -w airlock && npm run package -w airlock-remote)

rm -rf "$OUT" "$ZIP"
mkdir -p "$OUT"
cp "$ROOT/airlock-wrapper/target/$TARGET/release/airlock-wrapper.exe" "$OUT/"
cp "$ROOT/airlock/airlock.vsix" "$ROOT/airlock-remote/airlock-remote.vsix" "$OUT/"
cp "$ROOT/scripts/install-windows.ps1" "$OUT/"
cp "$ROOT/docs/install-windows.md" "$OUT/INSTALL.md"
(cd "$ROOT/release" && zip -qr "$ZIP" windows-x64)
echo "packaged: $OUT"
ls -l "$OUT" "$ZIP"
