#!/usr/bin/env bash
# Native runner only. Never upload the target tree or files outside the package allowlist.
set -euo pipefail
shopt -s nullglob
: "${PLATFORM:?}" "${VERSION:?}"
test "$VERSION" = "$(node scripts/check-version.mjs)"
base=target/release/bundle
case "$PLATFORM" in
  windows-x64) packages=("$base"/nsis/*-setup.exe); ext=exe ;;
  macos-arm64|macos-x64) packages=("$base"/dmg/*.dmg); ext=dmg ;;
  linux-x64) packages=("$base"/deb/*.deb); ext=deb ;;
  *) echo 'Unknown platform' >&2; exit 1 ;;
esac
test "${#packages[@]}" -eq 1
package=${packages[0]}
test -s "$package" && test ! -L "$package"
work=$(mktemp -d)
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then hdiutil detach "$work/mnt" || return 1; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
case "$ext" in
  exe)
    # check-release.mjs has already matched PE architecture, NSIS inputs and IPC.
    cmp target/engine/release/tdl-rust.exe target/release/tdl-rust.exe
    grep -Fq '/oname=LICENSE"' target/release/nsis/x64/installer.nsi
    ;;
  deb)
    test "$(dpkg-deb -f "$package" Architecture)" = amd64
    dpkg-deb -x "$package" "$work/unpacked"
    bin="$work/unpacked/usr/bin"
    test -x "$bin/tg-downloader"
    test -x "$bin/tdl-rust"
    cmp target/engine/release/tdl-rust "$bin/tdl-rust"
    node scripts/probe-engine.mjs "$bin/tdl-rust"
    resources=$(find "$work/unpacked/usr/lib" -name FIRST-RUN.md -type f)
    test -n "$resources"
    resources=$(dirname "$resources")
    ;;
  dmg)
    mkdir "$work/mnt"
    hdiutil attach -readonly -nobrowse -mountpoint "$work/mnt" "$package"
    mounted=true
    contents="$work/mnt/TG Downloader.app/Contents"
    bin="$contents/MacOS"
    resources="$contents/Resources"
    arch=arm64
    if [[ "$PLATFORM" == macos-x64 ]]; then arch=x86_64; fi
    for f in tg-downloader tdl-rust; do
      test -x "$bin/$f"
      lipo "$bin/$f" -verify_arch "$arch"
    done
    node scripts/probe-engine.mjs "$bin/tdl-rust"
    ;;
esac
if [[ "$ext" != exe ]]; then
  cmp LICENSE "$resources/LICENSE"
  cmp docs/FIRST-RUN.md "$resources/FIRST-RUN.md"
  for f in THIRD-PARTY.txt tmd-grammers/{LICENSE,LICENSE-MIT,LICENSE-APACHE}; do
    cmp "licenses/$f" "$resources/licenses/$f"
  done
fi
out="TGDownloader-$VERSION-$PLATFORM.$ext"
mkdir target/verified
cp "$package" "target/verified/$out"
cd target/verified
# Git Bash defaults to a '*' binary marker, GNU/Linux and macOS to spaces.
# Hash bytes via Node and emit one canonical sha256sum line on all platforms.
node --input-type=module - "$out" <<'NODE'
import {createHash} from 'node:crypto';
import {createReadStream, writeFileSync} from 'node:fs';
const name = process.argv[2];
const hash = createHash('sha256');
for await (const chunk of createReadStream(name)) hash.update(chunk);
writeFileSync(`${name}.sha256`, `${hash.digest('hex')}  ${name}\n`);
NODE
cat "$out.sha256"
