#!/bin/bash
# Prepare a signed App Store Connect IPA. Upload it with Transporter after inspecting the archive.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
: "${OH_APPLE_TEAM_ID:?Set the developer account team ID}"
: "${OH_IOS_BUNDLE_ID:?Set the registered iPhone bundle identifier}"
: "${OH_BUILD_NUMBER:?Set an unused numeric App Store Connect build number}"
[[ $OH_APPLE_TEAM_ID =~ ^[[:alnum:]]{10}$ && $OH_IOS_BUNDLE_ID =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ && $OH_BUILD_NUMBER =~ ^[1-9][0-9]*$ ]]
out=${1:-"$root/dist/apple"}
mkdir -p "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
xcodebuild -project "$root/iphone/OpenHarness.xcodeproj" -scheme OpenHarness -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$stage/OpenHarness.xcarchive" \
  -allowProvisioningUpdates "DEVELOPMENT_TEAM=$OH_APPLE_TEAM_ID" \
  "PRODUCT_BUNDLE_IDENTIFIER=$OH_IOS_BUNDLE_ID" "CURRENT_PROJECT_VERSION=$OH_BUILD_NUMBER" archive
cat > "$stage/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>method</key><string>app-store-connect</string>
<key>destination</key><string>export</string>
<key>signingStyle</key><string>automatic</string>
<key>teamID</key><string>$OH_APPLE_TEAM_ID</string>
<key>manageAppVersionAndBuildNumber</key><false/>
</dict></plist>
PLIST
xcodebuild -exportArchive -archivePath "$stage/OpenHarness.xcarchive" -exportOptionsPlist "$stage/export.plist" \
  -allowProvisioningUpdates -exportPath "$stage/export"
ipa=("$stage/export/"*.ipa)
[[ ${#ipa[@]} == 1 && -f ${ipa[0]} ]]
cp "${ipa[0]}" "$out/OpenHarness-TestFlight-$OH_BUILD_NUMBER.ipa"
