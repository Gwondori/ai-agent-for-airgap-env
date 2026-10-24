#!/bin/sh
# macOS 에서 로컬 OS 별 배포 묶음을 모두 만든다: darwin-arm64, linux-x64, win32-x64.
# 각 묶음에는 airlock.vsix(그 OS 용 wrapper 두 개와 airlock-remote.vsix 포함)와 예비용 airlock-remote.vsix 가 들어 있다.
# airlock-remote.vsix 는 원격(Linux)에서 실행되므로 로컬 OS 와 무관하게 같다.
#
# 사용법: scripts/package-all.sh
# 결과: release/<target>/ 와 release/airlock-<target>.zip
# 전제: macOS arm64, rustup target x86_64-pc-windows-gnu·x86_64-unknown-linux-musl, mingw-w64(x86_64-w64-mingw32-gcc),
#       zig 와 cargo-zigbuild(Linux 정적 링크 빌드), 루트에서 npm install 완료
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATES="airlock-claude-code-wrapper airlock-codex-wrapper"

for CRATE in $CRATES; do
    cargo test --manifest-path "$ROOT/$CRATE/Cargo.toml"
done
(cd "$ROOT" && npm run typecheck && npm test)

# 인자: vsce target, rust target, cargo 빌드 명령(build|zigbuild), 실행 파일 확장자, 함께 넣을 설치 안내(없으면 빈 값)
package() {
    VSCE_TARGET="$1"
    RUST_TARGET="$2"
    BUILD="$3"
    EXE="$4"
    INSTALL_DOC="$5"
    for CRATE in $CRATES; do
        cargo "$BUILD" --release --target "$RUST_TARGET" --manifest-path "$ROOT/$CRATE/Cargo.toml"
    done
    node "$ROOT/scripts/bundle-airlock.mjs" --target "$VSCE_TARGET" \
        --wrapper "$ROOT/airlock-claude-code-wrapper/target/$RUST_TARGET/release/airlock-wrapper$EXE" \
        --codex-wrapper "$ROOT/airlock-codex-wrapper/target/$RUST_TARGET/release/airlock-codex-wrapper$EXE"
    OUT="$ROOT/release/$VSCE_TARGET"
    ZIP="$ROOT/release/airlock-$VSCE_TARGET.zip"
    rm -rf "$OUT" "$ZIP"
    mkdir -p "$OUT"
    cp "$ROOT/airlock/airlock.vsix" "$ROOT/airlock-remote/airlock-remote.vsix" "$OUT/"
    if [ -n "$INSTALL_DOC" ]; then
        cp "$ROOT/$INSTALL_DOC" "$OUT/INSTALL.md"
    fi
    (cd "$ROOT/release" && zip -qr "$ZIP" "$VSCE_TARGET")
}

package darwin-arm64 aarch64-apple-darwin build "" ""
package linux-x64 x86_64-unknown-linux-musl zigbuild "" ""
package win32-x64 x86_64-pc-windows-gnu build .exe docs/install-windows.md

echo "packaged:"
ls -l "$ROOT/release"/airlock-*.zip
