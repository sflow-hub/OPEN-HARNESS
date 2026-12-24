#!/usr/bin/python3
"""Renew the installed personal build with Xcode, using this Mac's signed-in account."""
import argparse
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import subprocess
import tempfile
import time
import uuid


LABEL = "dev.openharness.iphone-renewal"
HOME = Path.home()
BASE = HOME / "Library/Application Support/dev.openharness.desktop/iphone-renewal"
JOB = HOME / "Library/LaunchAgents" / (LABEL + ".plist")
WORKER = BASE / "renew-iphone.py"
PLAN = BASE / "plan.json"
DOMAIN = f"gui/{os.getuid()}"
CACHE = HOME / "Library/Developer/Xcode/UserData/Provisioning Profiles"
SOURCE = BASE / "snapshot"
SCHEME = "OpenHarness"
HOUR = 3600
LEAD = 72 * HOUR
DEVICE_HELP = "Bring this iPhone near the Mac on the same Wi-Fi or connect it by USB and unlock it."
BUSY = "Open Harness may be in use. The Mac will try again at the next check."
SIGN_HELP = "Check the Apple Account in Xcode Settings and make sure iOS support is installed."
BUILD_HELP = "The installed app changed. Run the renewal setup for the build you want to keep."


class Retry(Exception):
    """Only display actions that are safe to include in a local status report."""


def run(args, help_text, timeout=45):
    try:
        return subprocess.run(list(map(str, args)), check=True, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=timeout).stdout
    except (OSError, subprocess.SubprocessError):
        raise Retry(help_text) from None


def atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
    os.replace(f.name, path)


def save(plan):
    atomic(PLAN, (json.dumps(plan, indent=2) + "\n").encode())


def local(epoch):
    return datetime.datetime.fromtimestamp(epoch).astimezone().strftime("%b %d, %Y at %I:%M %p %Z")


def ctl(*args, timeout=25):
    with tempfile.TemporaryDirectory(dir=BASE) as tmp:
        output = Path(tmp) / "result.json"
        run(["/usr/bin/xcrun", "devicectl", *args, "--quiet", "--timeout", timeout,
             "--json-output", output], DEVICE_HELP, timeout + 10)
        return json.loads(output.read_bytes())["result"]


def paired_phone(udid):
    # A wireless phone can be listed with stale properties until CoreDevice connects.
    device = ctl("device", "info", "details", "--device", udid)
    if (device.get("hardwareProperties", {}).get("udid") != udid or
            device.get("connectionProperties", {}).get("pairingState") != "paired"):
        raise Retry(DEVICE_HELP)
    return device


def check_phone(plan, *, before_install=False):
    device = paired_phone(plan["udid"])
    apps = ctl("device", "info", "apps", "--device", plan["udid"], "--bundle-id", plan["bundle"])["apps"]
    if device.get("deviceProperties", {}).get("developerModeStatus") in (None, "unknown"):
        device = paired_phone(plan["udid"])
    developer = device.get("deviceProperties", {}).get("developerModeStatus")
    if developer in (None, "unknown"):
        raise Retry(DEVICE_HELP)
    if developer != "enabled":
        raise Retry("Check that this iPhone is trusted in Xcode and still has Developer Mode enabled.")
    builds = {plan["build"]}
    if before_install and plan.get("restoreFrom"):
        builds.add(plan["restoreFrom"])
    if (len(apps) != 1 or not apps[0].get("builtByDeveloper")
            or apps[0].get("bundleIdentifier") != plan["bundle"] or apps[0].get("version") != plan["version"]
            or apps[0].get("bundleVersion") not in builds):
        raise Retry(BUILD_HELP)
    return device["connectionProperties"].get("transportType", "paired")


def check_idle(plan):
    # Installing closes the app. Suspended processes can also appear here, so
    # prefer an idle window until the final day instead of blocking indefinitely.
    try:
        lock = ctl("device", "info", "lockState", "--device", plan["udid"])
        if lock.get("passcodeRequired"):
            return
        apps = ctl("device", "info", "processes", "--device", plan["udid"],
                   "--filter", "executable.lastPathComponent == 'OpenHarness'")
    except Retry:
        # Some devices allow updates without developer process inspection.
        return
    if apps.get("runningProcesses"):
        raise Retry(BUSY)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def inspect_app(app, udid):
    run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], SIGN_HELP)
    signed = plistlib.loads(run(["/usr/bin/codesign", "-d", "--entitlements", ":-", app], SIGN_HELP))
    info = plistlib.loads((app / "Info.plist").read_bytes())
    file = app / "embedded.mobileprovision"
    profile = plistlib.loads(run(["/usr/bin/security", "cms", "-D", "-i", file], SIGN_HELP))
    team = signed.get("com.apple.developer.team-identifier", "")
    bundle = "dev.openharness.personal.t" + team.lower()
    app_id = team + "." + bundle
    if (not re.fullmatch(r"[A-Z0-9]{10}", team) or not profile.get("LocalProvision")
            or not profile.get("IsXcodeManaged") or profile["TeamIdentifier"] != [team]
            or info["CFBundleIdentifier"] != bundle or info["CFBundleExecutable"] != SCHEME
            or signed.get("application-identifier") != app_id
            or profile["Entitlements"].get("application-identifier") != app_id
            or udid not in profile["ProvisionedDevices"]):
        raise Retry("Check the original personal signing team, app identifier and iPhone in Xcode.")
    return dict(udid=udid, team=team, bundle=bundle, version=info["CFBundleShortVersionString"],
                build=info["CFBundleVersion"], entitlements=hashlib.sha256(plistlib.dumps(signed)).hexdigest(),
                expires=int(profile["ExpirationDate"].replace(tzinfo=datetime.timezone.utc).timestamp()),
                profile=str(uuid.UUID(profile["UUID"])).upper(), digest=sha(file))


def snapshot(root, dst):
    # Build from this tested release, even if the working tree is edited, moved or unavailable to launchd.
    phone = root / "iphone"
    for pattern in ("*.m", "*.h", "Info.plist", "PrivacyInfo.xcprivacy", "Target.xcconfig",
                    "icons/*.png", "Assets.xcassets/**/*", "web/*",
                    "OpenHarness.xcodeproj/xcshareddata/xcschemes/OpenHarness.xcscheme"):
        for file in phone.glob(pattern):
            if file.is_file():
                out = dst / file.relative_to(root)
                out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(file, out)
    lib = Path("target/aarch64-apple-ios/release/libopen_harness_ios.a")
    (dst / lib).parent.mkdir(parents=True)
    shutil.copyfile(root / lib, dst / lib)
    # The bridge is already built. Do not invoke Cargo, Git or build scripts from a scheduled job.
    project = Path("iphone/OpenHarness.xcodeproj/project.pbxproj")
    pbx = plistlib.loads(run(["/usr/bin/plutil", "-convert", "xml1", "-o", "-", root / project], BUILD_HELP))
    objects = pbx["objects"]
    scripts = [key for key, obj in objects.items() if obj["isa"] == "PBXShellScriptBuildPhase"]
    if [objects[key]["name"] for key in scripts] != ["Build encrypted phone link"]:
        raise Retry("Review the updated Xcode build phases before enabling background renewal.")
    for obj in objects.values():
        if "buildPhases" in obj:
            obj["buildPhases"] = [key for key in obj["buildPhases"] if key not in scripts]
    for key in scripts:
        del objects[key]
    (dst / project).write_bytes(plistlib.dumps(pbx))


def build(plan, source, derived):
    run(["/usr/bin/xcrun", "xcodebuild", "-quiet", "-project", source / "iphone/OpenHarness.xcodeproj",
         "-scheme", SCHEME, "-configuration", "Debug", "-derivedDataPath", derived,
         "-destination", "platform=iOS,id=" + plan["udid"], "-destination-timeout", "30",
         "-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration",
         "DEVELOPMENT_TEAM=" + plan["team"], "PRODUCT_BUNDLE_IDENTIFIER=" + plan["bundle"],
         "CODE_SIGN_STYLE=Automatic", "build"], SIGN_HELP, 240)
    app = derived / "Build/Products/Debug-iphoneos/OpenHarness.app"
    new = inspect_app(app, plan["udid"])
    if any(plan[k] != new[k] for k in ("bundle", "team", "version", "build", "entitlements")):
        raise Retry(BUILD_HELP)
    return app, new


@contextlib.contextmanager
def fresh_profile(plan):
    # Xcode otherwise reuses its cached seven-day profile. Only set aside the exact
    # file embedded in the installed app. Never revoke profiles or touch other apps.
    name = str(uuid.UUID(plan["profile"])).upper() + ".mobileprovision"
    cached = CACHE / name
    backup = BASE / "previous.mobileprovision"
    if cached.is_file() and not cached.is_symlink() and sha(cached) == plan["digest"]:
        os.replace(cached, backup)
    try:
        yield
    except BaseException:
        if not cached.exists() and backup.is_file() and sha(backup) == plan["digest"]:
            os.replace(backup, cached)
        raise


def queue_restore(plan, test_app):
    # Only the original snapshot is built. The signed test copy identifies
    # the exact intervening build that this one installation may replace.
    test = inspect_app(test_app, plan["udid"])
    if (any(test[k] != plan[k] for k in ("bundle", "team", "version", "entitlements"))
            or not test["build"] or test["build"] == plan["build"]):
        raise Retry(BUILD_HELP)
    plan.update(restoreFrom=test["build"], next=0, message="Waiting to restore the saved build.")
    save(plan)


def renew(plan, prefer_idle):
    check_phone(plan, before_install=True)
    if prefer_idle:
        check_idle(plan)
    with tempfile.TemporaryDirectory(dir=BASE) as temp:
        with fresh_profile(plan):
            app, new = build(plan, SOURCE, Path(temp) / "build")
            if new["expires"] <= max(plan["expires"], time.time() + 24 * HOUR):
                raise Retry("Xcode returned an old profile. The Mac will try signing again.")
        # A manual update or a disconnect may have intervened during signing.
        check_phone(plan, before_install=True)
        if prefer_idle:
            check_idle(plan)
        ctl("device", "install", "app", "--device", plan["udid"], app, timeout=120)
        check_phone(new)
        plan.update(new)
        plan.pop("restoreFrom", None)


def is_loaded():
    return subprocess.run(["/bin/launchctl", "print", DOMAIN + "/" + LABEL],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def unload():
    if is_loaded():
        run(["/bin/launchctl", "bootout", DOMAIN + "/" + LABEL], "Could not unload the user renewal job.")


def agent():
    return dict(Label=LABEL, ProgramArguments=["/usr/bin/python3", "-I", "-B", str(WORKER), "tick"],
                RunAtLoad=True, StartCalendarInterval=[{"Minute": 0}, {"Minute": 30}],
                ProcessType="Background", WorkingDirectory=str(BASE))


def start_job():
    JOB.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    atomic(JOB, plistlib.dumps(agent()))
    run(["/bin/launchctl", "bootstrap", DOMAIN, JOB], "macOS could not start renewal. Check Login Items in System Settings.")


def enable(early):
    root = Path(__file__).resolve().parents[2]
    installer = runpy.run_path(str(root / "scripts/apple/install-iphone.command"))
    usb = plistlib.loads(run(["/usr/sbin/ioreg", "-a", "-p", "IOUSB", "-l", "-w", "0"], DEVICE_HELP))
    phones = list(installer["usb_phones"](usb))
    if len(phones) != 1:
        raise Retry("Connect only the intended iPhone by USB for setup.")
    udid = installer["destination"](ctl("list", "devices")["devices"], phones[0])
    installed = root / "target/iphone-local/Build/Products/Debug-iphoneos/OpenHarness.app"
    plan = inspect_app(installed, udid)
    check_phone(plan)
    if PLAN.exists():
        previous = json.loads(PLAN.read_bytes())
        if any(plan[k] != previous[k] for k in ("udid", "bundle", "team")):
            raise Retry("This Mac already has a renewal plan for a different iPhone or team.")
        if plan["build"] == previous["build"] and previous["expires"] > plan["expires"]:
            plan = previous
    with tempfile.TemporaryDirectory(dir=BASE) as temp:
        stage = Path(temp) / "snapshot"
        snapshot(root, stage)
        built, _ = build(plan, stage, Path(temp) / "build")
        for resource in ("web/app.js", "web/app.css", "web/index.html"):
            if sha(built / resource) != sha(installed / resource):
                raise Retry(BUILD_HELP)
        if JOB.exists() and plistlib.loads(JOB.read_bytes()).get("ProgramArguments") != agent()["ProgramArguments"]:
            raise Retry("Another program uses this launch agent name.")
        unload()
        if SOURCE.exists():
            SOURCE.rename(Path(temp) / "old")
        stage.rename(SOURCE)
    atomic(WORKER, Path(__file__).read_bytes())
    plan.update(next=0 if early else plan["expires"] - LEAD, message="Ready")
    save(plan)
    start_job()
    print("Enabled automatic renewal. The Mac will check twice an hour while signed in.")


def notify(message):
    # A local, non-interactive notice only if the renewal is at risk.
    import ctypes as c
    cf = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    make = cf.CFStringCreateWithCString
    make.argtypes = [c.c_void_p, c.c_char_p, c.c_uint32]
    make.restype = c.c_void_p
    show = cf.CFUserNotificationDisplayNotice
    show.argtypes = [c.c_double, c.c_ulong] + [c.c_void_p] * 6
    show(120, 1, None, None, None, make(None, b"Open Harness iPhone renewal", 0x08000100),
         make(None, message.encode(), 0x08000100), None)


def tick(plan, force=False):
    now = int(time.time())
    alert = False
    if force or now >= plan["next"]:
        try:
            renew(plan, prefer_idle=not force and plan["expires"] - now > 24 * HOUR)
        except (Retry, KeyError, ValueError, OSError) as error:
            message = str(error) if isinstance(error, Retry) else "Check Xcode and the iPhone renewal setup."
            delay = 0 if message in (DEVICE_HELP, BUSY) else (HOUR if plan["expires"] - now <= 24 * HOUR else 6 * HOUR)
            plan.update(message=message, next=now + delay)
            if plan["expires"] - now <= 24 * HOUR and now - plan.get("alerted", 0) >= 24 * HOUR:
                plan["alerted"] = now
                alert = True
        else:
            plan.update(message="Renewed and verified", renewed=int(time.time()), next=plan["expires"] - LEAD)
    plan["checked"] = int(time.time())
    save(plan)
    if alert:
        notify("Open Harness on iPhone " + ("expires " if plan["expires"] > now else "expired ") +
               local(plan["expires"]) + ". " + plan["message"])


def status(plan):
    active = is_loaded()
    print("Automatic renewal is " + ("on" if active else "off") + ".")
    print("Open Harness", plan["version"], "build", plan["build"])
    if plan.get("restoreFrom"):
        print("One-time restore queued from test build", plan["restoreFrom"])
    print("Profile expires", local(plan["expires"]))
    if plan.get("checked"):
        print("Last check", local(plan["checked"]))
    if plan.get("renewed"):
        print("Last renewal", local(plan["renewed"]))
    print(plan["message"])
    if active:
        print("Next attempt at the first check on or after", local(plan["next"]) if plan["next"] else "setup")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["enable", "status", "check", "renew", "disable", "resume", "tick"], nargs="?", default="status")
    parser.add_argument("--renew-now", action="store_true", help="Request an early renewal at setup")
    parser.add_argument("--restore-from", type=Path, metavar="TEST.app",
                        help="With renew, allow one replacement of this signed test build by the saved build")
    args = parser.parse_args()
    if args.restore_from and args.action != "renew":
        parser.error("--restore-from requires renew")
    os.umask(0o077)
    os.environ["DEVELOPER_DIR"] = "/Applications/Xcode.app/Contents/Developer"
    BASE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (BASE / "lock").open("a") as lock:
        try:
            # RunAtLoad can start before the setup process releases the lock.
            fcntl.flock(lock, fcntl.LOCK_EX | (0 if args.action == "tick" else fcntl.LOCK_NB))
        except BlockingIOError:
            raise Retry("Renewal is already running. Check status in a minute.") from None
        if args.action == "enable":
            enable(args.renew_now)
            return
        if not PLAN.exists():
            raise Retry("Run enable after installing Open Harness by USB.")
        plan = json.loads(PLAN.read_bytes())
        if args.restore_from:
            queue_restore(plan, args.restore_from)
            # The scheduled copy must understand the one-time restore on retry.
            atomic(WORKER, Path(__file__).read_bytes())
        if args.action == "disable":
            unload()
            JOB.unlink(missing_ok=True)
            print("Automatic renewal is off. The iPhone app and its data are unchanged.")
            return
        if args.action == "resume" and not is_loaded():
            start_job()
        if args.action == "check":
            print("Verified matching iPhone and installed app over", check_phone(plan))
        if args.action in ("tick", "renew"):
            tick(plan, args.action == "renew")
        if args.action != "tick":
            status(plan)


if __name__ == "__main__":
    try:
        main()
    except (Retry, ValueError) as error:
        raise SystemExit(str(error))
