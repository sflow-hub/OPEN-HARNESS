# Set up Open Harness on your Mac and iPhone

Your Mac hosts the conversation. Start there. You can add the phone after your first conversation succeeds.

1. Open the project's **GitHub Releases** page and choose the Mac and iPhone release. Download its Mac disk image for your Mac's processor. In the disk image, drag **Open Harness** into **Applications** and open it. If you downloaded the repository ZIP, use the same Releases page. The source build is for contributors. [GitHub Releases](https://github.com/sflow-hub/OPEN-HARNESS/releases)
2. Follow **Set up** on the Mac. If prompted, install or open Docker Desktop and wait for the engine. Create the suggested Codex assistant and let its first image finish preparing. Click the ChatGPT sign-in button and approve access in your browser. Return to Open Harness and choose **Send test message**. A completed answer unlocks the phone step.
3. Choose **Connect my iPhone**. Install Tailscale on both devices and sign into the same private network. In your tailnet's DNS settings enable MagicDNS and HTTPS. Choose **Set up private HTTPS**. If Tailscale asks for permission, use the link for this Mac, approve it as a tailnet administrator, then retry. [Tailscale HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates)
4. On the iPhone, open the **Join TestFlight** link in the same release and install Open Harness. The native beta requires iOS 17.5 or later. On the Mac choose **Pair a phone**. On the iPhone choose **Pair with desktop** and scan. On the Mac choose **Refresh**, compare the fingerprint on both screens, then choose **Confirm**.
5. Open the same conversation under **Jobs** on the Mac and **Activity** on the iPhone. Send a follow-up from the phone. Leave the Mac window on the conversation to see the reply arrive automatically. Tailscale must stay connected on both devices and the Mac must remain awake.

**Release availability.** A maintainer must publish the signed Mac download and the approved TestFlight invitation together. A file labeled `-local.dmg` or a personal-signing IPA is a developer test build. If the Releases page has no Mac and iPhone beta yet, the beginner distribution is pending.

**If setup stops.** Reopen **Set up** to resume. On a different network, first check that both devices are online in Tailscale. For an expired QR, choose **Pair a phone** again. Use **Revoke** on the Mac for a lost phone. **Forget desktop** on the phone clears its saved pairing. Pair again to restore access.
