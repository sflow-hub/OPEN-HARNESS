# Open Harness Remote for iPhone

This personal-device pilot connects an iPhone running iOS 17.5 or later to the native Open Harness coordinator. The phone can see named agents, their runs and workers, send tasks, and follow results. Hermes runs expose follow-up messages and pending approvals when their saved configuration supports those actions.

## Install

On an Apple silicon Mac, extract the desktop ZIP and keep both executables beside **Open Harness Remote.command**. Open the launcher. Choose **Existing workspace** and select the Open Harness project or its state folder to use your agents and machines. **Pilot workspace** creates a separate workspace under your account’s Application Support folder. The launcher defaults to loopback port 4327. A workspace can be open in one coordinator at a time. For an installed coordinator, stop that instance during an idle window and run the new binary with its original state directory, bind, port, and upstream proxy settings so existing workers keep their route. Worker hosts keep their current configuration.

Connect the iPhone to your Mac. Open the Xcode project in the supplied Xcode kit. In **Signing & Capabilities**, select your team and a unique bundle identifier. Select the iPhone, press **Run**, and follow the prompts to turn on **Settings → Privacy & Security → Developer Mode**, restart, and confirm. The kit includes its device transport library. Alternatively, re-sign the supplied arm64 IPA with a device provisioning profile using your usual sideloading tool. The downloadable IPA has a local code seal and requires personal signing. Keeping the same Apple team and bundle identifier on updates lets the app retain its Keychain pairing. [Apple’s device signing instructions](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices) · [Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)

## Pair and use

1. In the desktop dashboard, open **More → Remote Access**, turn it on and choose **Pair a phone**. Reload the page after the helper starts if needed.
2. On the iPhone, tap **Pair with desktop** and scan the QR. If the camera is unavailable, tap **Enter code** and paste the full invitation displayed with the QR. Each invitation lasts five minutes and admits one phone.
3. Choose **Refresh** on the desktop to see the pending phone. Compare all eight groups of the phone fingerprint with the pending device on the desktop, then confirm. The iPhone opens the workspace automatically.
4. Switch the phone to cellular and open **Connection** to see the coordinator and worker status. The desktop must remain awake, online, and running Open Harness. A reachable worker with a configured harness and model is needed to execute a run. Closing the phone app leaves accepted work on the coordinator.

**Revoke** on the desktop ends that phone’s access. **Turn off** disconnects phones and pauses remote access. **Forget desktop** on the phone removes its local pairing identity. A new pairing requires a fresh invitation and confirmation. For manual HTTPS, use **Connect with HTTPS** and enter the trusted coordinator origin and operator token. That token is held in memory for the manual session.

## Transport and builds

Both endpoints use Iroh 1.5.0. The phone authenticates the desktop ID embedded in the invitation and keeps its own identity in device-only Keychain storage. The desktop helper connects to the coordinator through inherited process pipes. Each request is limited to permitted phone operations. Direct connections and relay fallback use end-to-end encryption. The public n0 discovery and relay services are shared, rate-limited pilot infrastructure with no uptime guarantee. [Iroh relay documentation](https://docs.iroh.computer/concepts/relays)

To build from the repository, use Rust 1.91 or later for the isolated transport crate. From the repository root:

```sh
cargo build --release --locked -p open-harness
cargo build --release --locked --manifest-path runtime/phone-link/Cargo.toml --bin open-harness-phone-link
cp runtime/phone-link/target/release/open-harness-phone-link target/release/
rustup target add aarch64-apple-ios
./iphone/build-phone-link.sh
./iphone/build-ipa.sh "$PWD/OpenHarness-Remote.ipa"
```

The paths in the example assume Cargo's default target directories. The iPhone build needs a device SDK, normally provided by Xcode. The Xcode project targets physical iPhones. From the repository, run the library build before opening the project. The standalone Xcode kit already includes that library.
