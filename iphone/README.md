# Open Harness for iPhone

Use an iPhone running iOS 16 or later. The app connects to your existing Rust coordinator and uses its named agents, run queue, event history, Hermes follow-ups, and pending approvals. An agent and an available worker are required to execute a task.

## Install the IPA

Connect your iPhone to your computer and trust it. Open Sideloadly, select the iPhone, choose `OpenHarness.ipa`, and start signing with your own Apple account in the tool. Follow the on-device prompts to trust the developer if requested. In **Settings → Privacy & Security → Developer Mode**, enable Developer Mode, restart, and confirm. Free Personal Team provisioning generally expires after seven days and requires a refresh.

The prebuilt IPA contains an arm64 iOS executable. Your installer must sign and provision it for your device. [Sideloadly](https://sideloadly.io/) · [Apple Developer Mode](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device)

## Install with Xcode

Open `OpenHarness.xcodeproj` on a Mac with Xcode. In **Signing & Capabilities**, select your Personal Team and a bundle identifier unique to your account. Select the paired iPhone as the run destination and press Run. [Apple device signing guide](https://developer.apple.com/documentation/xcode/running-your-app-on-simulated-or-physical-devices)

## Connect your workspace

Tap **Connect**. Enter the direct HTTPS origin for your coordinator and its operator token. The coordinator host can show the token locally with `open-harness token`. The address must be reachable from your phone with a certificate trusted by iOS. A private VPN and HTTPS reverse proxy are supported when they allow the phone's bearer-authenticated API requests. Keep the coordinator's default loopback binding behind the proxy. The iPhone's own localhost address points to the phone.

The native app remembers the successfully connected address. It keeps the token in memory until disconnect or process exit. Closing the app leaves accepted jobs on the coordinator. If a connection drops before a submission is acknowledged, check Activity before resubmitting.

## Continue on another device

Point both clients at one running coordinator. On macOS, the desktop app can attach to a coordinator already running on this Mac. Put its loopback port number on one line in `~/Library/Application Support/dev.openharness.desktop/shared-coordinator-port` and reopen the app. The iPhone uses the private HTTPS origin that forwards to that port. Delete the port file and reopen the desktop app to return to its standalone workspace.

On desktop, open **Jobs** and select **Watch**. On iPhone, open **Activity** and select a turn. Both show the saved conversation. Use **Send reply** after the latest turn finishes. The open desktop conversation automatically shows replies sent from iPhone. If you are viewing an older turn on iPhone, tap **Open latest turn** to continue. Updated ChatGPT-plan workers resume the Codex thread on the same worker. For older jobs and other harnesses, the coordinator supplies recent saved prompts and answers as context.

## Build a re-signable archive

From this directory on macOS, run:

```sh
./build-ipa.sh ~/Downloads/OpenHarness.ipa
```

The script uses the selected iPhoneOS SDK or checks `/Applications/Xcode.app` if the default Command Line Tools are selected. Set `DEVELOPER_DIR` to use Xcode from another location. If you already have a standalone iPhoneOS SDK, you can build with the macOS Command Line Tools:

```sh
IPHONEOS_SDK="/path/to/iPhoneOS.sdk" ./build-ipa.sh ~/Downloads/OpenHarness.ipa
```

The archive contains the app executable, icons, and first-party interface assets. Sign it for your device when installing.
