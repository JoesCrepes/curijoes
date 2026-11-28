#!/usr/bin/env python3
"""
Link the book connector to your Libby account, once.

This makes a new Libby "device" for the connector and copies your Libby
account onto it, the same way Libby's own "Copy To Another Device" adds a
second phone. At the end it prints a token. Put that token in Vercel as
LIBBY_IDENTITY_TOKEN and redeploy; the connector's borrow, hold, return and
cancel tools then act on the library cards in your Libby account.

Standard library only. On Windows:

    py scripts\\libby_setup.py              # this script shows a code, you enter it in Libby
    py scripts\\libby_setup.py --enter-code # Libby shows a code, you type it here
    py scripts\\libby_setup.py --check      # test the token in LIBBY_IDENTITY_TOKEN

Which way the code goes depends on your Libby version. Current Libby (help
article 6070) has the new device show the code and the phone enter it under
Menu > Copy To Another Device, so that's the default. If your phone shows a
code instead of asking for one, run again with --enter-code.

The token is a working sign-in to your Libby account: anyone who has it can
borrow, return and place holds on your cards. Treat it like a password. It
isn't saved anywhere by this script.

Uses Libby's unofficial API (the same calls as the libby-calibre-plugin and
odmpy projects), which OverDrive can change without notice.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = "https://sentry-read.svc.overdrive.com"
USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 11_1) AppleWebKit/537.36 (KHTML, like Gecko) Libby/BookTracker"
POLL_SECONDS = 2
POLL_LIMIT_SECONDS = 180


class LibbyFailed(Exception):
    pass


def call(path: str, token: str | None = None, method: str = "GET", body: dict | None = None) -> dict:
    headers = {"accept": "application/json", "user-agent": USER_AGENT}
    data = None
    if body is not None:
        headers["content-type"] = "application/json"
        data = json.dumps(body).encode()
    if token:
        headers["authorization"] = f"Bearer {token}"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            text = res.read().decode() or "{}"
    except urllib.error.HTTPError as err:
        detail = err.read().decode(errors="replace")[:300]
        raise LibbyFailed(f"{method} {path} failed with HTTP {err.code}: {detail}") from None
    except urllib.error.URLError as err:
        raise LibbyFailed(f"Couldn't reach Libby ({err.reason}). Check your connection and try again.") from None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        raise LibbyFailed(f"{method} {path} returned something that isn't JSON: {text[:200]}") from None


def new_identity() -> str:
    chip = call("/chip?client=dewey", method="POST")
    identity = chip.get("identity")
    if not identity:
        raise LibbyFailed(f"Libby didn't return a device identity: {json.dumps(chip)[:200]}")
    return identity


def sync(token: str) -> dict:
    return call("/chip/sync", token=token)


def library_key(card: dict) -> str:
    lib = card.get("library") or {}
    return lib.get("preferredKey") or lib.get("advantageKey") or str(lib.get("websiteId") or "?")


def describe(synced: dict) -> str:
    cards = synced.get("cards") or []
    loans = synced.get("loans") or []
    holds = synced.get("holds") or []
    lines = [f"Linked: {len(cards)} card(s), {len(loans)} loan(s), {len(holds)} hold(s)."]
    for card in cards:
        lib = card.get("library") or {}
        lines.append(f"  - {lib.get('name') or card.get('cardName') or 'Library'} (library key: {library_key(card)})")
    return "\n".join(lines)


def linked(synced: dict) -> bool:
    return bool(synced.get("cards")) or synced.get("result") == "synchronized"


def show_code_flow() -> str:
    identity = new_identity()
    res = call("/chip/clone/code", token=identity)
    code = str(res.get("code") or "")
    if not re.fullmatch(r"\d{8}", code):
        raise LibbyFailed(
            "Libby didn't hand out a setup code for this device "
            f"({json.dumps(res)[:200]}). Try again with --enter-code."
        )
    print()
    print(f"    Setup code:  {code[:4]} {code[4:]}")
    print()
    print("On your phone, in Libby: open the menu, choose Copy To Another Device")
    print("(under Your Information), and enter this code. Waiting up to 3 minutes...")
    deadline = time.monotonic() + POLL_LIMIT_SECONDS
    while time.monotonic() < deadline:
        time.sleep(POLL_SECONDS)
        synced = sync(identity)
        if linked(synced):
            return identity
    raise LibbyFailed(
        "Libby never confirmed the code. If your phone showed a code of its own instead "
        "of asking for one, run this again with --enter-code."
    )


def enter_code_flow() -> str:
    print("On your phone, in Libby: open the menu and choose Copy To Another Device.")
    raw = input("Type the 8-digit code Libby shows: ")
    code = re.sub(r"\s+", "", raw)
    if not re.fullmatch(r"\d{8}", code):
        raise LibbyFailed("That isn't 8 digits. Run the script again for a fresh try.")
    identity = new_identity()
    call("/chip/clone/code", token=identity, method="POST", body={"code": code})
    return identity


def copy_to_clipboard(text: str) -> bool:
    if os.name != "nt":
        return False
    try:
        subprocess.run(["clip"], input=text.encode("ascii", "ignore"), check=True)
        return True
    except (OSError, subprocess.CalledProcessError):
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description="Link the book connector to your Libby account (one time).")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--enter-code", action="store_true", help="Libby shows the code and you type it here (older Libby).")
    mode.add_argument("--check", action="store_true", help="Test the token in the LIBBY_IDENTITY_TOKEN environment variable.")
    parser.add_argument("--no-copy", action="store_true", help="On Windows, don't copy the token to the clipboard.")
    args = parser.parse_args()

    try:
        if args.check:
            token = os.environ.get("LIBBY_IDENTITY_TOKEN", "").strip()
            if not token:
                print("Set LIBBY_IDENTITY_TOKEN first, e.g. in PowerShell: $env:LIBBY_IDENTITY_TOKEN = '<token>'")
                return 2
            print(describe(sync(token)))
            return 0

        token = enter_code_flow() if args.enter_code else show_code_flow()
        synced = sync(token)
        if not synced.get("cards"):
            print("Libby linked this device, but your account has no library cards on it.")
            print("Add your card in Libby first, then run this again.")
            return 1
        print()
        print(describe(synced))
        print()
        print("Your token (keep it private; it signs in to your Libby account):")
        print()
        print(token)
        print()
        if not args.no_copy and copy_to_clipboard(token):
            print("It's also on your clipboard.")
        print("Next: in Vercel, set LIBBY_IDENTITY_TOKEN to this token for the book connector's")
        print("project (Production), then redeploy. If you use more than one library card, also set")
        print("LIBRARY_KEY to the library key above that you want by default.")
        return 0
    except LibbyFailed as err:
        print(f"Stopped: {err}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("\nStopped.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
