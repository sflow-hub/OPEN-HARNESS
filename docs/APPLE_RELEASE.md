# Build the Mac and iPhone release

Use a clean checkout of the release revision. The Mac app embeds the Rust coordinator and worker. A developer needs Rust with Cargo, the macOS command-line build tools and the project's locked dependencies. A distributable iPhone archive also needs full Xcode with the iPhone SDK and an enrolled Apple team. Install the Rust device target with `rustup target add aarch64-apple-ios`. The Mac reuses a compatible Docker engine. Tailscale is optional for private HTTPS. The nearby connection requires a private network and permission for local discovery.

## Local acceptance builds

On macOS from the repository root, run:

```sh
scripts/apple/build-mac.sh local
iphone/build-ipa.sh "$PWD/dist/apple/OpenHarness-personal.ipa"
iphone/tests/run.sh
cargo test --workspace --locked
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
```

The disk image and SHA-256 sidecar are under `dist/apple`. The personal IPA can be signed for a development device. The Mac disk image is built for the processor on the build machine. The local build mode uses an ad hoc signature.

## Signed distribution

1. On the signing Mac, configure a Developer ID Application identity and a notarytool Keychain profile. Set `OH_MAC_SIGNING_IDENTITY` and `OH_NOTARY_PROFILE` to their names. Run `scripts/apple/build-mac.sh release`. It verifies the embedded executable and app, creates and signs the disk image, submits it for notarization, staples the ticket, and checks Gatekeeper acceptance. Build and test each processor architecture you advertise.
2. With the Xcode account configured, set `OH_APPLE_TEAM_ID`, `OH_IOS_BUNDLE_ID` and an unused numeric `OH_BUILD_NUMBER`. The bundle ID must match the App Store Connect record. Run `scripts/apple/archive-iphone.sh`. The script requests managed provisioning and exports a signed App Store Connect IPA. Upload that file using Transporter, answer the export-compliance questionnaire for the actual build, complete the beta metadata, submit the external group for review, and obtain its TestFlight public link. [Apple's external testing guide](https://developer.apple.com/help/app-store-connect/test-a-beta-version/invite-external-testers/)
3. Create a GitHub release from the tested commit. Attach the notarized DMG and checksum, identify the supported Mac architecture, and include the real TestFlight invitation. After publication, the README and source ZIP setup guide both lead users to that release.

## Download page

Generate an offline preview with `python3 scripts/apple/download-page.py dist/apple/index.html`. It shows the pending downloads. Before publishing the page, use the approved links and the signed disk image together.

```sh
python3 scripts/apple/download-page.py --artifact "$OH_MAC_DMG" --mac "$OH_MAC_DOWNLOAD" \
  --iphone "$OH_IPHONE_INVITE" dist/apple/index.html
```

The release command checks the staple and Gatekeeper, compares the GitHub download to the verified DMG, and checks the Apple page for the product name. Confirm that the intended TestFlight group accepts a new tester on a clean phone. Publishing is separate. Verify that both updates retain workspace access or explain how to sign in and pair again before replacing a personal build.

## Unaided acceptance

Give a new tester the GitHub repository URL and a clean Mac account with access to an iPhone. Allow normal user sign-ins and approval prompts. Ask them to use the README without a Terminal, personal signing tools, shared operator token or help from the maintainer. Record software versions, points where help was needed, elapsed time and outcomes. Keep credentials and screenshots of invitations out of the record.

- From a new account, install the release and get a real answer to the tester’s own first question. The diagnostic prompt under **Advanced → Set up → Help and diagnostics** is optional.
- Reopen the Mac app during setup and confirm it resumes the same assistant.
- Install from TestFlight, choose **Continue on iPhone** on the Mac, then **Find my Mac** on the iPhone. Verify the comparison, restricted approvals and handoff on Wi-Fi. Reject a mismatched request and test expiry separately.
- With explicit permission for away access, configure either the optional relay on both devices or the separate private HTTPS pairing. For a nearby pairing with the relay enabled, tap **Devices → Test cellular**. Wait for **Cellular verified** before sending a question that needs context from the desktop turn. Confirm the two-minute test returns to automatic routing with the draft intact. Separately verify a physical Wi-Fi transition for release and test private HTTPS with an enrolled VPN device. Observe the answer on the untouched Mac window and one copy of each message on the phone.
- Force-quit the iPhone app, reopen it the next day, and continue without pairing again. Revoke that phone from the Mac and verify the phone loses access.

A scripted test and a maintainer's walkthrough should be recorded separately from the unaided run.

For automated desktop and phone UI coverage, install the repository's locked Node dependencies, run `npx playwright install webkit`, then `cargo build --locked` and `node tests/apple/handoff.cjs`. Run `node tests/apple/nearby.cjs` and `node tests/apple/phone-recovery.cjs` for separate iPhone UI fixtures. This test uses the real coordinator and phone grants in an isolated workspace, two WebKit views and a mock worker. The Tailscale endpoint and the camera are replaced with a local socket and a test invitation.
