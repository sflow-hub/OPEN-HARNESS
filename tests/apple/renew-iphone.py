"""Fixture checks for personal iPhone renewal. No real profiles, devices or launch services."""
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[2]
WORKER = runpy.run_path(str(ROOT / "scripts/apple/renew-iphone.py"))
HOUR = WORKER["HOUR"]
NOW = 1_900_000_000
Retry = WORKER["Retry"]


class RenewalTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.plan = dict(build="13", version="1.1", udid="original", bundle="dev.openharness.test",
                         team="TEST", entitlements="approved", profile="00112233-4455-6677-8899-AABBCCDDEEFF",
                         expires=NOW + 48 * HOUR, next=NOW, digest=hashlib.sha256(b"old").hexdigest())
        self.cache = self.base / "profiles"
        self.cache.mkdir()
        self.original = self.cache / (self.plan["profile"] + ".mobileprovision")
        self.original.write_bytes(b"old")
        self.app = {"bundleIdentifier":self.plan["bundle"], "version":"1.1", "bundleVersion":"13", "builtByDeveloper":True}
        self.phone = {"hardwareProperties":{"udid":"original"}, "deviceProperties":{"developerModeStatus":"enabled"},
                      "connectionProperties":{"pairingState":"paired","transportType":"wireless"}}
        self.ctl = Mock()
        self.notify = Mock()
        self.plan_path = self.base / "plan.json"
        change = patch.dict(WORKER["tick"].__globals__, BASE=self.base, CACHE=self.cache, PLAN=self.plan_path,
                            SOURCE=self.base, ctl=self.ctl, notify=self.notify)
        change.start()
        self.addCleanup(change.stop)
        clock = patch("time.time", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def test_half_hour_and_login_only_use_local_worker(self):
        job = WORKER["agent"]()
        self.assertTrue(job["RunAtLoad"])
        self.assertEqual(job["StartCalendarInterval"], [{"Minute":0},{"Minute":30}])
        self.assertEqual(job["ProgramArguments"], ["/usr/bin/python3","-I","-B",str(WORKER["WORKER"]),"tick"])

    def test_due_time_skips_phone_and_signing_until_window(self):
        self.plan.update(expires=NOW + 7*24*HOUR, next=NOW + 4*24*HOUR)
        WORKER["tick"](self.plan)
        self.ctl.assert_not_called()
        self.assertEqual(json.loads(self.plan_path.read_bytes())["checked"],NOW)
        self.assertEqual(self.original.read_bytes(),b"old")

    def test_only_the_paired_device_and_exact_installed_version(self):
        for interface in ("wired","wireless"):
            self.phone["connectionProperties"]["transportType"]=interface
            self.ctl.side_effect=[self.phone,{"apps":[self.app]}]
            self.assertEqual(WORKER["check_phone"](self.plan),interface)
        for other in ({**self.phone,"hardwareProperties":{"udid":"other"}},
                      {**self.phone,"connectionProperties":{"pairingState":"unpaired"}},
                      {**self.phone,"deviceProperties":{"developerModeStatus":"disabled"}}):
            self.ctl.side_effect=[other,{"apps":[self.app]}]
            with self.assertRaises(Retry):
                WORKER["check_phone"](self.plan)
        for apps in ([],[{**self.app,"bundleVersion":"14"}],[{**self.app,"builtByDeveloper":False}],
                     [{**self.app,"bundleIdentifier":"other"}]):
            self.ctl.side_effect=[self.phone,{"apps":apps}]
            with self.assertRaises(Retry):
                WORKER["check_phone"](self.plan)

    def test_paired_wireless_phone_refreshes_stale_properties(self):
        stale={**self.phone, "deviceProperties":{"developerModeStatus":"unknown"}}
        self.ctl.side_effect=[stale,{"apps":[self.app]},self.phone]
        self.assertEqual(WORKER["check_phone"](self.plan),"wireless")
        for call in self.ctl.call_args_list:
            self.assertEqual(call.args[3:5],("--device","original"))
        self.ctl.side_effect=[stale,{"apps":[self.app]},stale]
        with self.assertRaises(Retry):
            WORKER["check_phone"](self.plan)

    def test_busy_phone_waits_before_moving_any_profile(self):
        self.ctl.side_effect=[self.phone,{"apps":[self.app]},
                              {"passcodeRequired":False},{"runningProcesses":[{}]}]
        WORKER["tick"](self.plan)
        self.assertEqual(self.plan["message"],WORKER["BUSY"])
        self.assertEqual(self.plan["next"],NOW)
        self.assertEqual(self.original.read_bytes(),b"old")
        self.notify.assert_not_called()

    def test_restore_checks_signed_test_copy_before_changing_plan(self):
        test = {**self.plan, "build":"1302"}
        for key in ("bundle", "team", "version", "entitlements", "build"):
            bad = {**test, key:"other" if key!="build" else self.plan["build"]}
            with patch.dict(WORKER["queue_restore"].__globals__, inspect_app=Mock(return_value=bad)):
                with self.assertRaises(Retry):
                    WORKER["queue_restore"](self.plan, "test.app")
        self.assertNotIn("restoreFrom", self.plan)
        self.assertFalse(self.plan_path.exists())
        self.ctl.assert_not_called()

    def test_one_time_restore_waits_for_phone_and_requires_regular_build_on_readback(self):
        test = {**self.plan, "build":"1302"}
        inspect = Mock(return_value=test)
        with patch.dict(WORKER["queue_restore"].__globals__, inspect_app=inspect):
            WORKER["queue_restore"](self.plan, "test.app")
        inspect.assert_called_once_with("test.app", "original")
        self.ctl.side_effect=Retry(WORKER["DEVICE_HELP"])
        WORKER["tick"](self.plan)
        self.assertEqual(json.loads(self.plan_path.read_bytes())["restoreFrom"],"1302")
        testing=[self.phone,{"apps":[{**self.app,"bundleVersion":"1302"}]}]
        regular=[self.phone,{"apps":[self.app]}]
        other=[self.phone,{"apps":[{**self.app,"bundleVersion":"1303"}]}]
        fresh={**self.plan,"expires":NOW+7*24*HOUR}
        fresh.pop("restoreFrom")
        with patch.dict(WORKER["renew"].__globals__, build=Mock(return_value=("regular.app",fresh))):
            self.ctl.side_effect=testing+other
            with self.assertRaises(Retry):
                WORKER["renew"](self.plan,False)
            self.assertFalse(any("install" in c.args for c in self.ctl.call_args_list))
            self.ctl.side_effect=testing+testing+[{}]+testing
            WORKER["tick"](self.plan,force=True)
            self.assertNotIn("renewed",self.plan)
            self.assertIn("restoreFrom",self.plan)
            self.ctl.side_effect=testing+testing+[{}]+regular
            WORKER["tick"](self.plan,force=True)
        self.assertNotIn("restoreFrom",json.loads(self.plan_path.read_bytes()))
        self.assertEqual(self.plan["renewed"],NOW)
        self.ctl.side_effect=testing
        with self.assertRaises(Retry):
            WORKER["check_phone"](self.plan,before_install=True)

    def test_other_profile_never_moved(self):
        self.original.write_bytes(b"different")
        with WORKER["fresh_profile"](self.plan):
            self.assertEqual(self.original.read_bytes(),b"different")
        self.assertFalse((self.base / "previous.mobileprovision").exists())

    def test_restore_on_build_failure(self):
        with self.assertRaises(Retry):
            with WORKER["fresh_profile"](self.plan):
                self.assertFalse(self.original.exists())
                raise Retry("Apple unavailable")
        self.assertEqual(self.original.read_bytes(),b"old")

    def test_unchanged_or_short_lived_profile_never_installed(self):
        for expires in (self.plan["expires"],NOW-1,NOW + 23*HOUR):
            self.ctl.side_effect=[self.phone,{"apps":[self.app]}]
            with patch.dict(WORKER["renew"].__globals__, build=Mock(return_value=("app",{**self.plan,"expires":expires}))):
                with self.assertRaisesRegex(Retry,"old profile"):
                    WORKER["renew"](self.plan,False)
                self.assertEqual(self.original.read_bytes(),b"old")
                self.assertFalse(any("install" in c.args for c in self.ctl.call_args_list))

    def test_reject_changed_signature_or_identity(self):
        for key in ("bundle","team","build","version","entitlements"):
            with patch.dict(WORKER["build"].__globals__,run=Mock(),inspect_app=Mock(return_value={**self.plan,key:"changed"})):
                with self.assertRaises(Retry):
                    WORKER["build"](self.plan,self.base,self.base)

    def test_unreachable_device_retries_and_only_alerts_near_expiry(self):
        self.ctl.side_effect=Retry(WORKER["DEVICE_HELP"])
        WORKER["tick"](self.plan)
        self.assertEqual(self.plan["next"],NOW)
        self.notify.assert_not_called()
        self.plan["expires"]=NOW+HOUR
        WORKER["tick"](self.plan)
        WORKER["tick"](self.plan)
        self.notify.assert_called_once()
        self.assertNotIn("renewed",self.plan)

    def test_expiration_only_advances_after_install_and_read_back(self):
        self.plan["expires"]=NOW+HOUR
        old=self.plan["expires"]
        new={**self.plan,"expires":NOW+7*24*HOUR}
        checks=[self.phone,{"apps":[self.app]}]
        for interrupt in (True,False):
            self.ctl.side_effect=checks+checks+[{}]+([Retry(WORKER["DEVICE_HELP"])] if interrupt else checks)
            with patch.dict(WORKER["tick"].__globals__,build=Mock(return_value=("signed.app",new))):
                WORKER["tick"](self.plan)
            installed=json.loads(self.plan_path.read_bytes())
            if interrupt:
                self.assertEqual(installed["expires"],old)
            else:
                self.assertEqual(installed["expires"],new["expires"])
                self.assertEqual(installed["next"],NOW+4*24*HOUR)
                self.assertEqual(installed["renewed"],NOW)
        for call in self.ctl.call_args_list:
            self.assertNotIn("uninstall",call.args)
            self.assertNotIn("launch",call.args)
            if "install" in call.args:
                self.assertEqual(call.args,("device","install","app","--device","original","signed.app"))


if __name__ == "__main__":
    unittest.main()
