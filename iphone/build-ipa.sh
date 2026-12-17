#!/bin/sh
# Build a device archive for personal signing with a sideloading tool.
set -eu
src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
dest=${1:?Pass a destination ending in .ipa}
case "$dest" in /*) ;; *) dest="$PWD/$dest" ;; esac
case "$dest" in *.ipa) ;; *) echo 'Choose a .ipa destination.' >&2; exit 2 ;; esac
sdk=${IPHONEOS_SDK:-$(xcrun --sdk iphoneos --show-sdk-path)}
if [ ! -f "$sdk/SDKSettings.plist" ] || ! /usr/libexec/PlistBuddy -c 'Print :CanonicalName' "$sdk/SDKSettings.plist" | grep -q '^iphoneos'; then
    echo 'Supply an iPhone device SDK in IPHONEOS_SDK or select Xcode.' >&2
    exit 1
fi
stage=$(mktemp -d "${TMPDIR:-/tmp}/open-harness-iphone.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/Payload/OpenHarness.app"
mkdir -p "$app/web" "$(dirname "$dest")"
"$src/build-link.sh"
xcrun clang -target arm64-apple-ios17.5 -isysroot "$sdk" -fobjc-arc -fblocks -fno-autolink \
    -Os -Wall -Werror "$src/main.m" "$src/WorkspaceConnection.m" "$src/PairedPhone.m" "$src/InvitationScanner.m" "$src/PhoneHTTPS.m" "$src/NearbyBrowser.m" "$src/../target/aarch64-apple-ios/release/libopen_harness_ios.a" -framework CoreFoundation \
    -Wl,-dead_strip -lresolv -framework Security -framework SystemConfiguration -framework Network -framework AVFoundation -framework QuartzCore -framework CoreMedia -framework Foundation -framework UIKit -framework WebKit -framework CoreGraphics -o "$app/OpenHarness"
cp "$src/Info.plist" "$app/Info.plist"
cp "$src/PrivacyInfo.xcprivacy" "$app/"
plutil -replace CFBundleIdentifier -string org.openharness.remote "$app/Info.plist"
plutil -replace CFBundleVersion -string "$(awk '/^CURRENT_PROJECT_VERSION / { print $3 }' "$src/Target.xcconfig")" "$app/Info.plist"
plutil -insert CFBundleSupportedPlatforms -json '["iPhoneOS"]' "$app/Info.plist"
plutil -insert UIDeviceFamily -json '[1]' "$app/Info.plist"
plutil -convert binary1 "$app/Info.plist"
cp "$src/icons/AppIcon60@2x.png" "$src/icons/AppIcon60@3x.png" "$app/"
cp "$src/web/index.html" "$src/web/app.js" "$src/web/app.css" "$app/web/"
# This local signature seals the resources. The installer supplies the owner's device provisioning.
codesign --force --sign - --timestamp=none "$app"
codesign --verify --strict "$app"
(cd "$stage" && /usr/bin/zip -q -X -r "$stage/OpenHarness.ipa" Payload)
mv "$stage/OpenHarness.ipa" "$dest"
