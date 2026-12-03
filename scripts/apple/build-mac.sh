#!/bin/bash
# Run on a Mac of the target architecture. Local and distributable builds have distinct names.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
mode=${1:-release}
out=${2:-"$root/dist/apple"}
mkdir -p "$out"
out=$(cd "$out" && pwd)
case "$mode" in
  local) identity=-; extra=(--timestamp=none); suffix="-local" ;;
  release)
    : "${OH_MAC_SIGNING_IDENTITY:?Select a Developer ID Application signing identity}"
    : "${OH_NOTARY_PROFILE:?Select a notarytool Keychain profile}"
    identity=$OH_MAC_SIGNING_IDENTITY
    extra=(--timestamp --options runtime)
    suffix="" ;;
  *) echo "Usage: $0 [local|release] [output-directory]" >&2; exit 2 ;;
esac
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
target=$(rustc -vV | sed -n 's/^host: //p')
case "$target" in aarch64-apple-darwin|x86_64-apple-darwin) ;; *) echo "Build on macOS." >&2; exit 1;; esac
target_dir=${CARGO_TARGET_DIR:-"$root/target"}
mkdir -p "$target_dir"
export CARGO_TARGET_DIR=$(cd "$target_dir" && pwd)
cargo build --release --locked -p open-harness --bin open-harness
cargo build --release --locked --manifest-path desktop/mac/Cargo.toml
app="$stage/disk/Open Harness.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$CARGO_TARGET_DIR/release/open-harness-desktop" "$CARGO_TARGET_DIR/release/open-harness" "$app/Contents/MacOS/"
cp src-tauri/icons/icon.icns "$app/Contents/Resources/"
cp desktop/mac/Info.plist "$app/Contents/"
version=$(sed -n 's/^version = "\([0-9]*\.[0-9]*\.[0-9]*\).*"/\1/p' desktop/mac/Cargo.toml)
build_number=${OH_BUILD_NUMBER:-1}
[[ $build_number =~ ^[1-9][0-9]*$ && -n $version ]]
plutil -replace CFBundleShortVersionString -string "$version" "$app/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$build_number" "$app/Contents/Info.plist"
codesign --force --sign "$identity" "${extra[@]}" "$app/Contents/MacOS/open-harness"
codesign --force --sign "$identity" "${extra[@]}" "$app"
codesign --verify --deep --strict "$app"
ln -s /Applications "$stage/disk/Applications"
name="Open-Harness-Mac-${target%%-*}$suffix.dmg"
hdiutil create -quiet -volname "Open Harness" -srcfolder "$stage/disk" -format UDZO "$stage/$name"
if [[ $mode == release ]]; then
  codesign --force --sign "$identity" --timestamp "$stage/$name"
  xcrun notarytool submit "$stage/$name" --keychain-profile "$OH_NOTARY_PROFILE" --wait
  xcrun stapler staple "$stage/$name"
  xcrun stapler validate "$stage/$name"
  spctl --assess --type open --context context:primary-signature "$stage/$name"
fi
mv "$stage/$name" "$out/$name"
(cd "$out" && shasum -a 256 "$name" > "$name.sha256")
