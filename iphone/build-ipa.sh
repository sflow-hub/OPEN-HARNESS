#!/bin/sh
# Build a device archive for personal signing with a sideloading tool.
set -eu
src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
dest=${1:?Pass a destination ending in .ipa}
case "$dest" in /*) ;; *) dest="$PWD/$dest" ;; esac
case "$dest" in *.ipa) ;; *) echo 'Choose a .ipa destination.' >&2; exit 2 ;; esac
if [ -d "$dest" ]; then
    echo 'Choose a .ipa file destination, not an existing directory.' >&2
    exit 2
fi

sdk=${IPHONEOS_SDK:-}
if [ -z "$sdk" ]; then
    sdk=$(xcrun --sdk iphoneos --show-sdk-path 2>/dev/null) || sdk=
    if [ -z "$sdk" ] && [ -z "${DEVELOPER_DIR:-}" ] && [ -d /Applications/Xcode.app/Contents/Developer ]; then
        export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
        sdk=$(xcrun --sdk iphoneos --show-sdk-path 2>/dev/null) || sdk=
    fi
fi
if [ -z "$sdk" ]; then
    echo 'No iPhone device SDK found. Install Xcode with iOS support or set IPHONEOS_SDK to an existing iPhoneOS SDK.' >&2
    exit 1
fi
if ! plutil -extract CanonicalName raw -o - "$sdk/SDKSettings.plist" 2>/dev/null | grep -q '^iphoneos'; then
    printf 'The SDK at "%s" is not an iPhoneOS device SDK. Check IPHONEOS_SDK or your Xcode selection.\n' "$sdk" >&2
    exit 1
fi
stage=$(mktemp -d "${TMPDIR:-/tmp}/open-harness-iphone.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Payload/OpenHarness.app"
mkdir -p "$app/web" "$(dirname "$dest")"
xcrun clang -target arm64-apple-ios16.0 -isysroot "$sdk" -fobjc-arc -fblocks -fno-autolink \
    -Os -Wall -Werror "$src/main.m" "$src/WorkspaceConnection.m" \
    -framework Foundation -framework UIKit -framework WebKit -framework CoreGraphics -o "$app/OpenHarness"
cp "$src/Info.plist" "$app/Info.plist"
plutil -replace CFBundleIdentifier -string org.openharness.remote "$app/Info.plist"
plutil -convert binary1 "$app/Info.plist"
cp "$src/icons/AppIcon60@2x.png" "$src/icons/AppIcon60@3x.png" "$app/"
cp "$src/web/index.html" "$src/web/app.js" "$src/web/app.css" "$app/web/"
# This local signature seals the resources. The installer supplies the owner's device provisioning.
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
(cd "$stage" && /usr/bin/zip -q -X -r "$stage/OpenHarness.ipa" Payload)
mv "$stage/OpenHarness.ipa" "$dest"
