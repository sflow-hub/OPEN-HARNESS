# Open Harness for iPhone

Choose **Continue on iPhone** in a Mac chat, or **Devices → Add iPhone**. On iPhone, tap **Find my Mac**, allow Local Network access and choose the name shown on your Mac. Compare both numbers before confirming on the Mac. This also works through iPhone Mirroring.

The app stores its device key, the latest unsent draft and delivery receipts in the device-only Keychain. If the phone locks during an edit, the app can save the draft and pending receipt changes in an encrypted file on this iPhone. The file uses [Apple’s Protected Unless Open data protection](https://support.apple.com/guide/security/data-protection-classes-secb010e978a/web) and is excluded from backups. After unlock, the app saves the changes to Keychain, rotates the recovery key and removes the file. Restored drafts wait for you to tap **Send**.

The Mac can revoke the grant. The optional **Other ways to connect** section includes Tailscale QR and manual invitations, plus session-only operator HTTPS.

For cellular use, enable the relay on the Mac, then choose **Devices → Use encrypted relay → Test cellular** on the paired iPhone. Wait for **Cellular verified**. After two minutes the app returns to automatic routing. See [away-from-home setup](../docs/MAC_IPHONE_SETUP.md#use-away-from-home) for troubleshooting.

## Install on your own phone

The following steps are for contributors. Install Xcode and finish its first launch. Install Rust using rustup, then run `rustup target add aarch64-apple-ios`. The Apple silicon simulator uses `aarch64-apple-ios-sim`. The Xcode build phase runs [build-link.sh](build-link.sh) to compile the locked private phone transport. In **Xcode → Settings → Components**, install the iOS platform for this Xcode version. Sign in under **Apple Accounts** in Xcode, even if you already signed in on the Apple Developer website.

Open [OpenHarness.xcodeproj](OpenHarness.xcodeproj) and choose your team in **Signing & Capabilities** for the OpenHarness target. Connect one iPhone over USB, select it as the run destination and confirm trust. On the iPhone, turn on **Settings → Privacy & Security → Developer Mode**, restart, unlock and [confirm Turn On](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device).

Run [install-iphone.command](../scripts/apple/install-iphone.command) on the Mac. It uses Xcode's automatic signing to register the development device and a separate personal bundle identifier, then installs and opens the debug build. You can repeat this manually or enable automatic renewal below.

If the iPhone shows **Untrusted Developer**, the app is already installed. Open **Settings → General → VPN & Device Management**. Under **Developer App**, select your own Apple Account and check that Open Harness is listed. Tap **Trust** and then **Allow** to run apps from that developer. Tap the Open Harness icon on the Home Screen.

Use `--check` to check USB pairing, Developer Mode and the OpenHarness target's signing team together without building or registering the phone. Xcode verifies signing when it builds the app. If needed, set `DEVELOPER_DIR` to Xcode's `Contents/Developer` folder or `OH_APPLE_TEAM_ID` to your selected team.

## Automatic renewal on a personal team

After installing and testing your build, keep just that iPhone connected by USB. From the repository root, run `/usr/bin/python3 scripts/apple/renew-iphone.py enable`. This sets up a per-user Mac launch agent. The agent uses the tested build’s source files and compiled phone transport in its own private folder. Xcode handles signing with your existing account. To request an immediate first renewal, add `--renew-now`.

- [Apple’s free profiles](https://developer.apple.com/help/account/basics/about-your-developer-account/) last seven days. The Mac checks the deadline at login and twice an hour while you're signed in. Renewal starts three days before expiration. Keep Xcode signed in and the iPhone reachable over USB or [local Wi-Fi supported by Xcode](https://developer.apple.com/documentation/xcode/managing-your-simulated-and-physical-devices-in-device-hub). Unlock the iPhone after a restart.
- The helper sets aside only the [matching cached profile](https://developer.apple.com/help/account/provisioning-profiles/edit-download-or-delete-profiles) to request a fresh one. It verifies the signing team, app, device, permissions and expiration before an in-place update. The app may close during the update. The helper prefers an idle window until the last day, retries if the iPhone is away and requests attention on the Mac if time is running out.
- Run the same script with `status` for timing, `check` to verify the phone, `renew` for an immediate attempt, `disable` to stop, or `resume` to restart. Stopping leaves your installed app and saved renewal files in place. After installing a new build, run `enable` again to replace the saved build. The agent skips other devices, missing apps and different installed versions.

The local files are under `~/Library/Application Support/dev.openharness.desktop/iphone-renewal`. The job is `~/Library/LaunchAgents/dev.openharness.iphone-renewal.plist`.

If a temporary test build is still installed, run `/usr/bin/python3 scripts/apple/renew-iphone.py renew --restore-from /path/to/test/OpenHarness.app` with the signed test copy. The helper checks the team, app, device, version and permissions. It allows that test build to be replaced once by the saved regular build. If the phone is away, an enabled renewal job retries automatically. The exception clears when the Mac verifies the regular build on the phone.

## More information

- [Set up your Mac and iPhone](../docs/MAC_IPHONE_SETUP.md)
- [Build for local testing and TestFlight](../docs/APPLE_RELEASE.md)
