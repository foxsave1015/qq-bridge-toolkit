#!/usr/bin/env python3
"""Compose and optionally send one Bilibili comment. Dry-run unless you pass --yes.

Refuses to help with anything that looks like bypassing Bilibili's protections: if the endpoint
asks for a captcha this client stops and tells you to finish it in a browser.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ENDPOINT = "https://api.bilibili.com/x/v2/reply/add"
MAX_MESSAGE_CHARS = 1000
CAPTCHA_CODES = {12015, 12020}
BLOCK_CODES = {
    12015: "a captcha (slider) is required: complete it in a browser, this client will not solve it",
    12016: "the content was rejected as sensitive",
    12025: "the comment is too long",
    12051: "flooding: you are posting too fast",
    12035: "the uploader blocked you",
    -111: "csrf token missing or wrong (bili_jct must match the cookie)",
    -101: "not logged in: the cookie is missing or expired",
    -352: "risk control rejected the request",
    -412: "request blocked by risk control",
    -509: "flood control",
}


def log(message: str) -> None:
    print(message, file=sys.stderr)


def load_cookie(path: str | None) -> dict:
    if not path:
        return {}
    try:
        raw = open(path, encoding="utf-8").read().strip()
    except OSError as error:
        raise SystemExit(f"error: cannot read cookie file: {error}")
    pairs = {}
    for part in raw.split(";"):
        if "=" in part:
            key, value = part.split("=", 1)
            pairs[key.strip()] = value.strip()
    log("cookie names loaded: " + (", ".join(sorted(pairs)) or "none") + " (values are never printed)")
    return pairs


def aid_of(bvid: str | None, aid: int | None) -> int | None:
    if aid:
        return aid
    url = f"https://api.bilibili.com/x/web-interface/view?bvid={urllib.parse.quote(bvid)}"
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://www.bilibili.com/"})
    with urllib.request.urlopen(request, timeout=25) as response:
        payload = json.loads(response.read().decode("utf-8", "replace"))
    return (payload.get("data") or {}).get("aid")


def main(argv: list) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):
        pass
    parser = argparse.ArgumentParser(description="Send one Bilibili comment (dry-run by default).")
    parser.add_argument("--cookie-file", default=os.environ.get("BILI_COOKIE_FILE"),
                        help="Cookie file; must contain SESSDATA and bili_jct.")
    parser.add_argument("--bvid")
    parser.add_argument("--aid", type=int)
    parser.add_argument("--message", required=True, help="Comment text.")
    parser.add_argument("--reply-to", type=int, help="Root rpid to reply under.")
    parser.add_argument("--parent", type=int, help="Parent rpid for a nested reply.")
    parser.add_argument("--yes", action="store_true", help="Actually send. Without it nothing is posted.")
    args = parser.parse_args(argv)

    if not args.bvid and not args.aid:
        parser.error("pass --bvid or --aid")
    text = args.message.strip()
    if not text:
        parser.error("--message is empty")
    if len(text) > MAX_MESSAGE_CHARS:
        print(f"Refusing to send: {len(text)} characters exceeds the {MAX_MESSAGE_CHARS} character limit.")
        return 2

    cookie = load_cookie(args.cookie_file)
    missing = [name for name in ("SESSDATA", "bili_jct") if not cookie.get(name)]
    if missing and args.yes:
        print("A real send needs these cookies, which are missing: " + ", ".join(missing))
        return 2
    if missing:
        print(f"(dry run: no usable cookie; a real send would need {', '.join(missing)})")

    try:
        oid = aid_of(args.bvid, args.aid)
    except Exception as error:  # noqa: BLE001
        log(f"error resolving the video: {error}")
        return 3
    if not oid:
        print("Could not resolve the video id.")
        return 3

    fields = {"type": "1", "oid": str(oid), "message": text, "plat": "1"}
    if args.reply_to:
        fields["root"] = str(args.reply_to)
    if args.parent:
        fields["parent"] = str(args.parent)

    print("# Prepared comment")
    print(f"- target: aid {oid}, " + (f"reply under rpid {args.reply_to}" if args.reply_to else "top-level comment"))
    print(f"- length: {len(text)} characters")
    print(f"- text: {text}")
    if not args.yes:
        print("\nDRY RUN: nothing was sent. Re-run with --yes to post this as your own account.")
        print("- posting is your account speaking. Bilibili can hide a comment that returns success")
        print("  (shadow ban), so a sent comment must be re-read before anyone calls it published.")
        return 0

    fields["csrf"] = cookie["bili_jct"]
    body = urllib.parse.urlencode(fields).encode("utf-8")
    request = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={
        "User-Agent": "Mozilla/5.0",
        "Referer": "https://www.bilibili.com/",
        "Content-Type": "application/x-www-form-urlencoded",
        "Cookie": "; ".join(f"{k}={v}" for k, v in cookie.items()),
    })
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.URLError as error:
        log(f"network error: {error}")
        return 3
    code = payload.get("code")
    if code in CAPTCHA_CODES:
        print(f"\nStopped: {BLOCK_CODES.get(code, 'captcha required')}.")
        return 5
    if code != 0:
        print(f"\nNot sent: code {code} ({payload.get('message')}) - {BLOCK_CODES.get(code, 'see the Bilibili error list')}")
        return 4

    rpid = ((payload.get("data") or {}).get("rpid"))
    print(f"\nSend accepted, rpid {rpid}. Now verifying that it is actually visible...")
    time.sleep(3)
    try:
        check = urllib.request.Request(
            f"https://api.bilibili.com/x/v2/reply/reply?type=1&oid={oid}&root={args.reply_to or rpid}&ps=20&next=1",
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://www.bilibili.com/"})
        with urllib.request.urlopen(check, timeout=25) as response:
            found = json.loads(response.read().decode("utf-8", "replace"))
        visible = any((item.get("rpid") == rpid) for item in ((found.get("data") or {}).get("replies") or []))
    except Exception as error:  # noqa: BLE001
        log(f"verification request failed: {error}")
        visible = False
    if visible:
        print("Verified: the comment appears in the reply feed.")
    else:
        print("NOT verified: the send returned success but the comment is not readable back. "
              "This is what a hidden or shadow-limited comment looks like; do not assume it is live.")
    return 0 if visible else 6


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
