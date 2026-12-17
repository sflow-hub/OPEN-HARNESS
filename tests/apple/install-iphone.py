"""Exercise the iPhone installer without registering, signing or touching a real device."""
import contextlib
import io
import json
import os
from pathlib import Path
import plistlib
import runpy
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
INSTALLER = runpy.run_path(str(ROOT / "scripts/apple/install-iphone.command"))
UDID = "00000000-0123456789ABCDEF"
SERIAL = UDID.lower().replace("-", "")
USB = {"idVendor": 0x05AC, "USB Product Name": "iPhone", "USB Serial Number": SERIAL}
PHONE = {"hardwareProperties": {"udid": UDID}, "connectionProperties": {"pairingState": "paired"},
         "deviceProperties": {"developerModeStatus": "enabled"}}


class InstallTests(unittest.TestCase):
    def test_usb_identity(self):
        tree = {"IORegistryEntryChildren": [{"USB Product Name": "keyboard"}, USB]}
        self.assertEqual(list(INSTALLER["usb_phones"](tree)), [SERIAL])
        self.assertEqual(INSTALLER["destination"]([PHONE], SERIAL), UDID)
        for devices in ([], [PHONE, PHONE], [{**PHONE, "connectionProperties": {}}],
                        [{**PHONE, "deviceProperties": {}}], [{**PHONE, "hardwareProperties": {"udid": "other"}}]):
            with self.subTest(devices=devices), self.assertRaises(ValueError):
                INSTALLER["destination"](devices, SERIAL)

    def exercise(self, *, check=False, platform=True, profile=True, bundle=True, launch=True,
                 phone=PHONE, team="ABCD123456", xcode_team=""):
        calls = []

        def read(command, **kwargs):
            if command[0].endswith("ioreg"):
                return plistlib.dumps([USB])
            self.assertIn("-showBuildSettings", command)
            self.assertIn("generic/platform=iOS", command)
            if not platform:
                raise subprocess.CalledProcessError(64, command, stderr=b"error:iOS 26.5 is not installed.")
            return json.dumps([
                {"target": "Unrelated", "buildSettings": {"DEVELOPMENT_TEAM": "QQQQ123456"}},
                {"target": "OpenHarness", "buildSettings": {"DEVELOPMENT_TEAM": xcode_team}},
            ]).encode()

        def run(command, check):
            self.assertTrue(check)
            calls.append(command)
            if "list" in command:
                Path(command[-1]).write_text(json.dumps({"result": {"devices": [phone]}}))
            if "launch" in command and not launch:
                raise subprocess.CalledProcessError(1, command)
            if "build" in command:
                self.assertIn("platform=iOS,id=" + UDID, command)
                app = Path(command[command.index("-derivedDataPath")+1]) / "Build/Products/Debug-iphoneos/OpenHarness.app"
                self.assertIn(base, app.parents)
                app.mkdir(parents=True)
                identifier = "dev.openharness.personal.tabcd123456"
                self.assertIn("PRODUCT_BUNDLE_IDENTIFIER=" + identifier, command)
                (app / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": identifier if bundle else "other"}))
                if profile:
                    (app / "embedded.mobileprovision").touch()

        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            base = Path(tmp)
            (base / "usr/bin").mkdir(parents=True)
            (base / "usr/bin/xcodebuild").touch()
            stack.enter_context(patch.dict(os.environ, DEVELOPER_DIR=tmp, OH_APPLE_TEAM_ID=team))
            stack.enter_context(patch.object(sys, "argv", ["test"] + (["--check"] if check else [])))
            stack.enter_context(patch.object(subprocess, "check_output", read))
            stack.enter_context(patch.object(subprocess, "run", run))
            stack.enter_context(patch.dict(INSTALLER["main"].__globals__, ROOT=base))
            stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
            try:
                INSTALLER["main"]()
            finally:
                if not platform:
                    self.assertEqual(calls, [])
                if check or not profile or not bundle:
                    self.assertFalse(any("install" in c or "launch" in c for c in calls))
                if check or phone != PHONE or not (team or xcode_team):
                    self.assertFalse(any("build" in c for c in calls))
        return calls

    def test_missing_platform(self):
        for check in (True, False):
            with self.subTest(check=check), self.assertRaisesRegex(SystemExit, "Install iOS 26.5 .*Components"):
                self.exercise(check=check, platform=False)

    def test_check_never_builds(self):
        self.assertFalse(any("build" in c for c in self.exercise(check=True)))

    def test_phone_and_team_requirements_are_reported_together(self):
        disabled = {**PHONE, "deviceProperties": {"developerModeStatus": "disabled"}}
        for check in (True, False):
            with self.subTest(check=check), self.assertRaises(SystemExit) as error:
                self.exercise(check=check, phone=disabled, team="")
            self.assertIn("Developer Mode", str(error.exception))
            self.assertIn("Apple Accounts", str(error.exception))

    def test_target_team_only(self):
        with self.assertRaisesRegex(SystemExit, "Apple Accounts"):
            self.exercise(team="")
        self.assertIn("launch", self.exercise(team="", xcode_team="ABCD123456")[-1])

    def test_incomplete_build(self):
        for missing in ("profile", "bundle"):
            with self.subTest(missing=missing), self.assertRaisesRegex(SystemExit, "provisioned"):
                self.exercise(**{missing: False})

    def test_launch_failure_explains_device_trust_after_install(self):
        with self.assertRaisesRegex(SystemExit, "was installed") as error:
            self.exercise(launch=False)
        self.assertIn("Untrusted Developer", str(error.exception))
        self.assertIn("VPN & Device Management", str(error.exception))

    def test_install_and_launch(self):
        install, launch = self.exercise()[-2:]
        self.assertIn("install", install)
        self.assertIn("launch", launch)
        for command in (install, launch):
            self.assertEqual(command[command.index("--device")+1], UDID)
        self.assertEqual(launch[-1], "dev.openharness.personal.tabcd123456")


if __name__ == "__main__":
    unittest.main()
