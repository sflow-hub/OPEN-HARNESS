#!/bin/sh
# Run the real pairing and delivery state machine on macOS with isolated test storage and transport.
set -eu
src=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
stage=$(mktemp -d "${TMPDIR:-/tmp}/open-harness-phone-tests.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
xcrun clang -fobjc-arc -fblocks -I"$src" -framework Foundation -framework Security \
    -DSecItemCopyMatching=QAItemCopyMatching -DSecItemUpdate=QAItemUpdate -DSecItemAdd=QAItemAdd \
    -DSecItemDelete=QAItemDelete -DSecRandomCopyBytes=QARandomCopy \
    "$src/NearbyBrowser.m" "$src/PairedPhone.m" "$src/tests/paired-phone.m" -o "$stage/paired-phone"
CFFIXED_USER_HOME="$stage" "$stage/paired-phone"
