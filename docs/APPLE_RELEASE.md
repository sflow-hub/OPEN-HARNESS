# Build the Mac and iPhone release

Use a clean checkout of the release revision. The Mac app embeds the Rust coordinator and worker. A developer needs Rust with Cargo, the macOS command-line build tools and the project's locked dependencies. A distributable iPhone archive also needs full Xcode with the iPhone SDK and an enrolled Apple team. Docker Desktop and Tailscale are end-user services, separate from the application signing process.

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

## Unaided acceptance

Give a new tester the GitHub repository URL and a clean Mac account with access to an iPhone. Allow normal user sign-ins and approval prompts. Ask them to use the README without a Terminal, personal signing tools, shared operator token or help from the maintainer. Record software versions, points where help was needed, elapsed time and outcomes. Keep credentials and screenshots of invitations out of the record.

- From a new account, install the release and get a real answer from the desktop test conversation.
- Reopen the Mac app during setup and confirm it resumes the same assistant.
- Install from TestFlight, pair once, and open the desktop conversation on the iPhone.
- Turn off iPhone Wi-Fi, verify cellular and Tailscale, and send a question that needs context from the desktop turn. Observe the answer on the untouched Mac window and one copy of each message on the phone.
- Force-quit the iPhone app, reopen it the next day, and continue without pairing again. Revoke that phone from the Mac and verify the phone loses access.

A scripted test and a maintainer's walkthrough should be recorded separately from the unaided run.

For automated desktop and phone UI coverage, install the repository's locked Node dependencies, run `npx playwright install webkit`, then `cargo build --locked` and `node tests/apple/handoff.cjs`. This test uses the real coordinator and phone grants in an isolated workspace, two WebKit views and a mock worker. The Tailscale endpoint and the camera are replaced with a local socket and a test invitation.
