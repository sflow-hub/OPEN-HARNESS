#!/bin/sh
# Prepare the device library for either Xcode personal signing or build-ipa.sh.
set -eu
src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
target=aarch64-apple-ios
export IPHONEOS_DEPLOYMENT_TARGET=17.5
CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$HOME/Library/Caches/OpenHarness/phone-link"}
export CARGO_TARGET_DIR
cargo build --locked --release --lib --manifest-path "$src/../runtime/phone-link/Cargo.toml" --target "$target"
mkdir -p "$src/vendor"
cp "$CARGO_TARGET_DIR/$target/release/liboh_phone.a" "$src/vendor/liboh_phone.a"
