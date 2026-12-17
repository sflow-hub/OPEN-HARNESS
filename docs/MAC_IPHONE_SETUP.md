# Open Harness on Mac and iPhone

The Mac hosts your workspace. Start a chat there and pick it up on your iPhone. For the first pairing, put both devices on the same private Wi-Fi network. For access on cellular, follow [Use away from home](#use-away-from-home) before leaving.

## Install

If both apps are already installed, go straight to Chats. For a new installation, look for the signed Mac disk image and approved iPhone invitation in the same [GitHub release](https://github.com/sflow-hub/OPEN-HARNESS/releases). Drag Open Harness to Applications. Open the invitation on iPhone and install through TestFlight or the App Store. The iPhone app requires iOS 17.5 or later.

Public distribution is pending until the release owner publishes both links. Local disk images and personal iPhone builds are for development. Contributors can use the [Apple build guide](APPLE_RELEASE.md) and [personal iPhone installer](../iphone/README.md).

## Your first chat

1. Launch Open Harness on the Mac. It checks for a compatible Docker engine. If prompted, finish Docker Desktop setup. The app checks again automatically.
2. Choose **Continue with ChatGPT**. Approve the connection in your browser. Open Harness prepares an assistant on this Mac. Allow about 900 MB for the Codex runtime, plus space for the container engine.
3. You can start drafting while you wait. When Chats opens, review your question and choose **Send**. Sending uses your plan. A diagnostic test message is optional.
4. Use **Chats** to reopen conversations, **Approvals** to review requested actions and **Devices** to manage phone access. Other controls live under **Advanced**.

## Continue on iPhone

1. Choose **Continue on iPhone** in the conversation on your Mac. To pair without opening a chat, choose **Devices → Add iPhone**.
2. Tap **Find my Mac** on the iPhone. Allow Local Network access and choose the name displayed on your Mac.
3. Compare all eight digits. If they differ, choose **Reject**. If they match, choose **Numbers match · Pair** on the Mac. Your conversation opens on the iPhone.
4. Reply on either screen. **Continue on iPhone** reopens the selected conversation on a paired phone. You can also find the same conversation in Chats.

The iPhone can read chats and send messages that start work. Approval decisions stay on the Mac by default. Review device access under **Devices** on the Mac. Nearby discovery does not require a camera, an operator token or a VPN.

## If something interrupts you

- **Setup or sign-in stopped** — Reopen the Mac app or choose **Advanced → Set up**. Finish any pending Docker prompt or choose **Sign in again**. Keep the setup window open to preserve your draft.
- **No Mac found** — Keep both devices on the same private network with the Mac awake. Check Local Network permission for Open Harness under Privacy & Security. Create a fresh invitation on the Mac if five minutes have passed.
- **Connection interrupted** — The phone retries and preserves the latest unsent draft on the device. Review Chats before retrying a message with uncertain delivery. Retry the identical request to check its receipt.
- **Phone lost or replaced** — Choose **Devices → Remove device** on the Mac. To erase the pairing and drafts on a phone you still have, choose **Devices → Forget Mac** and confirm.
- **Typing through iPhone Mirroring** — If the keyboard stops delivering characters, quit and reopen iPhone Mirroring. Review your message before sending.

## Use away from home

1. Keep the Mac plugged in and connected to the internet with Open Harness running. The relay requests that macOS keep the Mac awake on external power. The display can still sleep and lock. Keep both devices nearby for setup.
2. On the Mac, choose **Devices → Use away from home → Enable encrypted relay**. Allow a few seconds for the phone to reconnect.
3. On iPhone, choose **Devices → Use encrypted relay**. The phone saves this preference on the device. [Iroh relays](https://docs.iroh.computer/concepts/relays) carry end-to-end encrypted traffic when a direct path is unavailable. Relay operators can see network addresses, public device IDs and timing. Public relays have no uptime guarantee.
4. Tap **Test cellular**. Wait for **Cellular verified**, then open Chats and try a message. During this test Open Harness requires cellular data, even when Wi-Fi is available for other apps. Return to **Devices → End cellular test** or let it finish automatically after two minutes. Cellular usage and your normal chat plan apply.
5. Away from home, open Chats normally. Automatic mode can switch between direct and relayed connections. No need to start a test each time. If you lose the connection, keep the draft, check that the Mac is online and allow mobile data for Open Harness in iPhone Settings.

To return to nearby access, choose **Devices → Use away from home → Use nearby only** on the Mac. Turn off the separate Tailscale HTTPS option too if you enabled it.

### Optional Tailscale HTTPS

Install Tailscale on both devices. On the physical iPhone, follow [Tailscale’s iOS setup](https://tailscale.com/docs/install/ios). Choose **Install → Allow** under **Add VPN Configuration**, or **Connect → Allow** if the app has opened to its main screen. Authenticate on the phone if asked. Sign in to the same Tailscale network as the Mac. If the Mac says it still needs permission after switching on the Network Extension, choose **Grant permissions** again.

Check for **Connected** in Tailscale. Select your Mac and tap **Ping device**. A reply confirms the private network works. You can stop here if you use the encrypted relay for chats. The separate HTTPS pairing below requires network-wide certificate support.

In **Devices → Advanced · Tailscale**, choose **Set up private HTTPS**. If Tailscale asks for Serve permission, clear **Tailscale Funnel (optional)** and enable only HTTPS. [Enabling HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates) allows other network members to request device certificates. Certified names are permanently logged. Return to Open Harness and retry setup. Only the phone service uses port 9443. Keep the dashboard private.

For a new HTTPS pairing, choose **Pair a phone**. Scan the QR under **Other ways to connect** or use **Enter pairing code** and the Mac’s **Pair manually** section. Compare the full fingerprints before confirming. The phone supports one saved Mac connection at a time. Keep your existing encrypted relay pairing if you want to continue using it. Forgetting it removes its drafts and delivery receipts.
