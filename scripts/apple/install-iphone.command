#!/usr/bin/python3
"""Build and launch a development copy on the single USB-connected iPhone."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[2]
PROJECT = ROOT / "iphone" / "OpenHarness.xcodeproj"


def usb_phones(tree):
    if isinstance(tree, list):
        for item in tree:
            yield from usb_phones(item)
        return
    if tree.get("idVendor") == 0x05AC and tree.get("USB Product Name") == "iPhone":
        serial = tree.get("USB Serial Number", "").replace("-", "").lower()
        if re.fullmatch(r"[a-f0-9]{24}|[a-f0-9]{40}", serial):
            yield serial
    yield from usb_phones(tree.get("IORegistryEntryChildren", []))


def destination(devices, serial):
    matches = [device for device in devices if
               device.get("hardwareProperties", {}).get("udid", "").replace("-", "").lower() == serial]
    if len(matches) != 1 or matches[0].get("connectionProperties", {}).get("pairingState") != "paired":
        raise ValueError("Unlock this iPhone and complete Trust in Finder and on the phone. Check the device in Xcode.")
    device = matches[0]
    if device.get("deviceProperties", {}).get("developerModeStatus") != "enabled":
        raise ValueError("On the iPhone, turn on Settings > Privacy & Security > Developer Mode. "
                         "Restart, unlock and confirm Turn On. If the setting is missing, select the phone in Xcode first.")
    return device["hardwareProperties"]["udid"]


def run(*args):
    subprocess.run(args, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Only check the prerequisites")
    args = parser.parse_args()
    phones = list(usb_phones(plistlib.loads(subprocess.check_output(
        ["/usr/sbin/ioreg", "-a", "-p", "IOUSB", "-l", "-w", "0"]))))
    if len(phones) != 1:
        raise SystemExit("Connect just the iPhone you want to install on with a USB cable.")
    print("Found one iPhone on USB.", flush=True)
    xcode = Path(os.environ.get("DEVELOPER_DIR", "/Applications/Xcode.app/Contents/Developer"))
    if not (xcode / "usr/bin/xcodebuild").is_file():
        raise SystemExit("Install the full Xcode app with iOS support and finish its first launch.\n"
                         "https://developer.apple.com/download/all/?q=Xcode")
    os.environ["DEVELOPER_DIR"] = str(xcode)
    # Xcode can report a bundled SDK even when all iOS build destinations are unavailable.
    try:
        settings = subprocess.check_output([
            "/usr/bin/xcrun", "xcodebuild", "-project", str(PROJECT), "-scheme", "OpenHarness",
            "-configuration", "Debug", "-destination", "generic/platform=iOS", "-showBuildSettings", "-json"
        ], stderr=subprocess.PIPE)
    except subprocess.CalledProcessError as error:
        message = error.stderr.decode(errors="replace")
        missing = re.search(r"(iOS [\d.]+) is not installed", message)
        if missing:
            raise SystemExit(f"Install {missing[1]} in Xcode > Settings > Components, then run this installer again.")
        raise SystemExit(message.strip() or "Open Xcode and finish installing iOS support.")
    problems = []
    with tempfile.TemporaryDirectory(prefix="open-harness-device-") as directory:
        listing = Path(directory) / "devices.json"
        run("/usr/bin/xcrun", "devicectl", "list", "devices", "--quiet", "--json-output", str(listing))
        devices = json.loads(listing.read_text())["result"]["devices"]
        try:
            udid = destination(devices, phones[0])
        except ValueError as error:
            problems.append(str(error))

    # Use only a team explicitly chosen in Xcode or by the operator.
    team = os.environ.get("OH_APPLE_TEAM_ID", "")
    if not team:
        targets = [item["buildSettings"] for item in json.loads(settings) if item.get("target") == "OpenHarness"]
        if len(targets) == 1:
            team = targets[0].get("DEVELOPMENT_TEAM", "")
    if not re.fullmatch(r"[A-Z0-9]{10}", team):
        problems.append("On the Mac, sign in under Xcode > Settings > Apple Accounts. "
                        "Select the OpenHarness target and choose your personal team under Signing & Capabilities.")
    if problems:
        raise SystemExit("\n".join(problems))
    if args.check:
        print("Xcode, iOS SDK, USB pairing, Developer Mode and team selection are ready. Signing is verified at build time.")
        return
    bundle = "dev.openharness.personal.t" + team.lower()
    build = ROOT / "target" / "iphone-local"
    app = build / "Build" / "Products" / "Debug-iphoneos" / "OpenHarness.app"
    run("/usr/bin/xcrun", "xcodebuild", "-quiet", "-project", str(PROJECT), "-scheme", "OpenHarness",
        "-configuration", "Debug", "-destination", "platform=iOS,id=" + udid, "-derivedDataPath", str(build),
        "-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration", "DEVELOPMENT_TEAM=" + team,
        "PRODUCT_BUNDLE_IDENTIFIER=" + bundle, "CODE_SIGN_STYLE=Automatic", "build")
    run("/usr/bin/codesign", "--verify", "--strict", str(app))
    if not (app / "embedded.mobileprovision").is_file() or plistlib.loads((app / "Info.plist").read_bytes())["CFBundleIdentifier"] != bundle:
        raise SystemExit("The build did not produce the expected provisioned iPhone app.")
    run("/usr/bin/xcrun", "devicectl", "device", "install", "app", "--device", udid, str(app))
    print("Installed Open Harness. Keep the phone unlocked for first launch.", flush=True)
    try:
        run("/usr/bin/xcrun", "devicectl", "device", "process", "launch", "--device", udid, bundle)
    except subprocess.CalledProcessError:
        raise SystemExit(
            "Open Harness was installed, but iOS didn't open it. Unlock the iPhone and tap Open Harness.\n"
            "If you see Untrusted Developer, open Settings > General > VPN & Device Management. "
            "Under Developer App, select your own Apple Account, check that Open Harness is listed, "
            "then tap Trust and Allow. Open the app again."
        ) from None
    print("Open Harness launched on the connected iPhone.")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode)
