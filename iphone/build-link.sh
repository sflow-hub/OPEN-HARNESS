#!/bin/bash
set -eu
export PATH="$HOME/.cargo/bin:$PATH"
cd "$(dirname "$0")/.."
case "${PLATFORM_NAME:-iphoneos}" in
    iphonesimulator) target=aarch64-apple-ios-sim ;;
    *) target=aarch64-apple-ios ;;
esac
export CARGO_TARGET_DIR="$PWD/target" IPHONEOS_DEPLOYMENT_TARGET=17.5
cargo build --manifest-path iphone/link/Cargo.toml --locked --target "$target" --release
