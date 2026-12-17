#!/usr/bin/env python3
"""Prepare the Apple download page. Nothing is published by this command."""
import argparse
import hashlib
import html
from pathlib import Path
import re
import subprocess
import tempfile


def checked_links(mac, phone, artifact):
    match = re.fullmatch(r"https://github\.com/sflow-hub/OPEN-HARNESS/releases/download/[a-zA-Z0-9._-]+/(Open-Harness-Mac-(aarch64|x86_64)\.dmg)", mac)
    if not match or match[1] != artifact.name:
        raise ValueError("Use the published GitHub release URL matching the signed Mac disk image.")
    if not re.fullmatch(r"https://(?:testflight\.apple\.com/join/[A-Za-z0-9]+|apps\.apple\.com/(?:[a-z]{2}/)?app/(?:[a-z0-9-]+/)?id[0-9]+)", phone):
        raise ValueError("Use the approved TestFlight or App Store link.")
    subprocess.run(["xcrun","stapler","validate",str(artifact)],check=True)
    subprocess.run(["spctl","--assess","--type","open","--context","context:primary-signature",str(artifact)],check=True)
    with tempfile.TemporaryDirectory() as directory:
        for url, name in [(mac, "download"), (phone, "listing")]:
            subprocess.run(["curl","--fail","--silent","--show-error","--location","--max-time","120",
                            "--proto","=https","--proto-redir","=https","--output",str(Path(directory)/name),url], check=True)
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        if digest != hashlib.sha256((Path(directory)/"download").read_bytes()).hexdigest():
            raise ValueError("The downloaded Mac build differs from the verified release.")
        if "open harness" not in (Path(directory)/"listing").read_text(errors="replace").lower():
            raise ValueError("Check that the iPhone invitation is visible and lists Open Harness.")
    return "Apple silicon" if match[2]=="aarch64" else "Intel", digest


def page(mac=None, phone=None, artifact=None):
    if any((mac,phone,artifact)):
        if not all((mac,phone,artifact)):
            raise ValueError("Supply both approved links and the signed disk image together.")
        chip, checksum=checked_links(mac,phone,artifact)
        label="Join TestFlight" if "testflight.apple.com" in phone else "Get on the App Store"
        desktop=f'<a href="{html.escape(mac)}">Download for {chip}</a><details><summary>SHA-256</summary><code>{checksum}</code></details>'
        mobile=f'<a href="{html.escape(phone)}">{label}</a>'
    else:
        desktop="<strong>Mac download pending</strong>"
        mobile="<strong>iPhone invitation pending</strong>"
    return f"""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Get Open Harness</title>
<style>
*{{box-sizing:border-box}}body{{margin:0;background:#f5f7f1;color:#1b2b21;font:17px/1.52 -apple-system,system-ui,sans-serif}}
main{{max-width:940px;padding:7vh 24px;margin:auto}}header{{font-weight:700}}b{{display:inline-block;transform:skew(-14deg);margin-right:10px;padding:4px 11px;border-radius:9px;background:#c7eb90}}
h1{{font-size:clamp(36px,6vw,66px);letter-spacing:-.05em;line-height:1.04;margin:8vh 0 24px;max-width:19ch}}
section{{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:20px;margin:40px 0}}
article{{background:white;border:1px solid #dce0d6;border-radius:20px;padding:28px}}h2{{margin:0;font-size:23px;letter-spacing:-.04em}}
a,strong{{display:inline-block;background:#203a2b;border-radius:12px;color:white;padding:12px 16px;text-decoration:none;font-weight:600}}
strong{{background:#edf3e5;color:#405039}}details{{margin-top:15px;overflow-wrap:anywhere}}summary{{cursor:pointer}}p{{max-width:65ch}}
</style><main><header><b aria-hidden="true">H</b> Open Harness</header>
<h1>Start on your Mac.<br>Pick up on iPhone.</h1>
<p>Your Mac runs your assistant. Keep it awake and on the same Wi-Fi network to chat from your phone.</p>
<section><article><h2>1. Set up your Mac</h2>
<p>Drag Open Harness into Applications. Open it, finish any Docker setup and choose Continue with ChatGPT. Your messages use your plan.</p>{desktop}</article>
<article><h2>2. Add your iPhone</h2>
<p>In a chat on your Mac, choose Continue on iPhone. Open the iPhone app, tap Find my Mac and choose the matching name.</p>{mobile}</article></section>
<p>Compare both numbers before pairing. Approvals stay on your Mac unless you change access in Devices.</p></main></html>"""


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mac")
    parser.add_argument("--iphone")
    parser.add_argument("--artifact",type=Path)
    parser.add_argument("output",type=Path)
    args=parser.parse_args()
    try:
        content=page(args.mac,args.iphone,args.artifact)
    except (ValueError,subprocess.CalledProcessError,OSError) as error:
        parser.error(str(error))
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(content)
