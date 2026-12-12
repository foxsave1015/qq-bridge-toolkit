#!/usr/bin/env python3
"""Compose and optionally send one Bilibili comment. Dry-run unless you pass --yes.

Refuses to help with anything that looks like bypassing Bilibili's protections: if the endpoint
asks for a captcha this client stops and tells you to finish it in a browser.

Standard library only. Cookie values are never printed, and neither is the csrf token (bili_jct).

Exit codes:
  0 sent and read back (or a successful dry run)
  2 refused locally: no usable cookie for --yes, message too long, empty message, and every argparse
    usage error (argparse always exits 2)
  3 could not reach or make sense of the id-resolution or verification request
  4 not sent: the endpoint answered with an error code
  5 stopped: a captcha (slider) is required — a human has to finish it in a browser
  6 send was accepted but could not be read back: possibly hidden or shadow-limited
  7 unexpected internal error (set BILI_DEBUG=1 for the traceback)
  8 not sent: risk control rejected the request (-352 / -412 / -509), more attempts make it worse
 130 interrupted by the user (Ctrl-C)
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request

ENDPOINT = "https://api.bilibili.com/x/v2/reply/add"
VIEW_ENDPOINT = "https://api.bilibili.com/x/web-interface/view"
REPLY_FLOOR_ENDPOINT = "https://api.bilibili.com/x/v2/reply/reply"
FLAT_FEED_ENDPOINT = "https://api.bilibili.com/x/v2/reply"
MAX_MESSAGE_CHARS = 1000
# A send is not readable back instantly; these pauses are waits, not retries.
PUBLISH_DELAY = 3
FEED_PAUSE = 2
CAPTCHA_CODES = {12015, 12020}
RISK_CODES = {-352, -412, -509, -799}
HEADERS = {"User-Agent": "Mozilla/5.0", "Referer": "https://www.bilibili.com/"}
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

EXIT_OK = 0
EXIT_REFUSED = 2
EXIT_REQUEST = 3
EXIT_NOT_SENT = 4
EXIT_CAPTCHA = 5
EXIT_UNVERIFIED = 6
EXIT_UNEXPECTED = 7
EXIT_RISK = 8


class SendError(Exception):
    """A failure with a classification and an exit code, so the caller never sees a bare stack."""

    def __init__(self, message: str, exit_code: int = EXIT_REQUEST, kind: str = "request"):
        super().__init__(message)
        self.exit_code = exit_code
        self.kind = kind


def log(message: str) -> None:
    print(message, file=sys.stderr)


def normalize_streams() -> None:
    """Windows consoles default to a code page that mangles Chinese output and error text."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass


def load_cookie(path: str | None) -> dict:
    if not path:
        return {}
    try:
        # utf-8-sig: a browser export or a pasted file often carries a BOM, which would silently
        # turn the first cookie name into "\ufeffSESSDATA" and read as "missing".
        with open(path, encoding="utf-8-sig") as handle:
            raw = handle.read().strip()
    except OSError as error:
        raise SendError(f"cannot read cookie file {path}: {error.strerror or error}",
                        EXIT_REFUSED, "config") from error
    pairs = {}
    for part in raw.split(";"):
        if "=" in part:
            key, value = part.split("=", 1)
            pairs[key.strip()] = value.strip()
    if not pairs:
        raise SendError(f"cookie file {path} holds no `name=value` pairs", EXIT_REFUSED, "config")
    log("cookie names loaded: " + (", ".join(sorted(pairs)) or "none") + " (values are never printed)")
    return pairs


class Http:
    """Transport seam. The offline test replaces this object instead of reaching for the network."""

    def get_json(self, url: str) -> dict:
        return self._json(self._open(url), url)

    def post_form(self, url: str, fields: dict, cookie_header: str) -> dict:
        body = urllib.parse.urlencode(fields).encode("utf-8")
        headers = dict(HEADERS)
        headers.update({"Content-Type": "application/x-www-form-urlencoded", "Cookie": cookie_header})
        request = urllib.request.Request(url, data=body, method="POST", headers=headers)
        return self._json(self._open(request, body, url), url)

    @staticmethod
    def _open(request, data=None, url=""):
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return response.read(2 * 1024 * 1024)
        except urllib.error.HTTPError as error:
            raise SendError(f"HTTP {error.code} from {url}", EXIT_REQUEST, "transport") from error
        except urllib.error.URLError as error:
            raise SendError(f"network failure for {url}: {getattr(error, 'reason', error)}",
                            EXIT_REQUEST, "transport") from error

    @staticmethod
    def _json(raw: bytes, url: str) -> dict:
        try:
            payload = json.loads(raw.decode("utf-8", "replace"))
        except ValueError as error:
            # An HTML login or captcha page here would otherwise surface as a json.stack trace.
            preview = re.sub(r"\s+", " ", raw.decode("utf-8", "replace"))[:160]
            raise SendError(f"{url} answered with something that is not JSON ({error}); "
                            f"start of body: {preview!r}", EXIT_REQUEST, "malformed") from error
        if not isinstance(payload, dict):
            raise SendError(f"{url} returned {type(payload).__name__}, not a JSON object",
                            EXIT_REQUEST, "malformed")
        return payload


def cookie_header(cookie: dict) -> str:
    return "; ".join(f"{k}={v}" for k, v in cookie.items())


def aid_of(http: Http, bvid: str | None, aid: int | None) -> int:
    """Resolve the numeric oid the comment endpoint needs, and say why when it cannot."""
    if aid:
        return int(aid)
    url = f"{VIEW_ENDPOINT}?bvid={urllib.parse.quote(bvid)}"
    payload = http.get_json(url)
    code = payload.get("code")
    if code != 0:
        note = BLOCK_CODES.get(code, "see the Bilibili error list")
        kind = "risk" if code in RISK_CODES else "api"
        raise SendError(f"{url.split('?', 1)[0]}: code {code} ({payload.get('message')}) - {note}",
                        EXIT_RISK if code in RISK_CODES else EXIT_REQUEST, kind)
    resolved = (payload.get("data") or {}).get("aid")
    if not resolved:
        raise SendError(f"{VIEW_ENDPOINT} returned code 0 with no aid for {bvid}: the video does not "
                        "exist, was deleted, or is not visible from here", EXIT_REQUEST, "api")
    return int(resolved)


def find_comment(http: Http, oid: int, rpid, root, sleeper) -> tuple[bool, list]:
    """Look the sent comment up in the anonymous feeds that can show it, and report what was tried.

    A success code alone never means "published": Bilibili accepts a comment and then hides it.
    """
    tried = []
    if not rpid:
        return False, ["the send returned no rpid, so there is nothing to read back"]
    if root:
        floor_url = f"{REPLY_FLOOR_ENDPOINT}?type=1&oid={oid}&root={root}&ps=20&next=1"
        try:
            payload = http.get_json(floor_url)
            nested = ((payload.get("data") or {}).get("replies")) or []
            hit = any(item.get("rpid") == rpid for item in nested)
            tried.append(f"{REPLY_FLOOR_ENDPOINT} root={root}: {len(nested)} child(ren), "
                         f"{'found' if hit else 'not found'} rpid {rpid}")
            if hit:
                return True, tried
        except SendError as error:
            tried.append(f"{REPLY_FLOOR_ENDPOINT}: check failed ({error})")
    else:
        # A top-level comment is not its own reply floor, so searching below its rpid proves nothing.
        tried.append("x/v2/reply/reply skipped: a top-level comment is not its own reply floor")
    for page in (1, 2):
        flat_url = f"{FLAT_FEED_ENDPOINT}?type=1&oid={oid}&pn={page}&ps=49&sort=2"
        try:
            payload = http.get_json(flat_url)
        except SendError as error:
            tried.append(f"{FLAT_FEED_ENDPOINT}: check failed ({error})")
            break
        rows = ((payload.get("data") or {}).get("replies")) or []
        hit = any(item.get("rpid") == rpid for item in rows)
        tried.append(f"{FLAT_FEED_ENDPOINT} pn={page}: {len(rows)} row(s), "
                     f"{'found' if hit else 'not found'} rpid {rpid}")
        if hit:
            return True, tried
        sleeper(FEED_PAUSE)
    return False, tried


def main(argv: list, http: Http | None = None, sleeper=None) -> int:
    """`http` and `sleeper` are the offline-test seams; the command line is unchanged."""
    normalize_streams()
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
    # Explicit None checks: a fake transport or a recording sleeper can be falsy before it is used.
    http = Http() if http is None else http
    sleeper = time.sleep if sleeper is None else sleeper

    if not args.bvid and not args.aid:
        parser.error("pass --bvid or --aid")
    text = args.message.strip()
    if not text:
        parser.error("--message is empty")
    if len(text) > MAX_MESSAGE_CHARS:
        print(f"Refusing to send: {len(text)} characters exceeds the {MAX_MESSAGE_CHARS} character limit.")
        return EXIT_REFUSED

    try:
        cookie = load_cookie(args.cookie_file)
    except SendError as error:
        log(f"error: {error} (exit {error.exit_code})")
        return error.exit_code
    missing = [name for name in ("SESSDATA", "bili_jct") if not cookie.get(name)]
    if missing and args.yes:
        print("A real send needs these cookies, which are missing: " + ", ".join(missing))
        return EXIT_REFUSED
    if missing:
        print(f"(dry run: no usable cookie; a real send would need {', '.join(missing)})")

    try:
        oid = aid_of(http, args.bvid, args.aid)
    except SendError as error:
        log(f"error: resolving the video failed ({error.kind}, exit {error.exit_code}): {error}")
        return error.exit_code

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
        return EXIT_OK

    # csrf goes only into the request body, never into anything printed.
    fields["csrf"] = cookie["bili_jct"]
    try:
        payload = http.post_form(ENDPOINT, fields, cookie_header(cookie))
    except SendError as error:
        log(f"error: the send request failed ({error.kind}, exit {error.exit_code}): {error}")
        return error.exit_code
    code = payload.get("code")
    if code in CAPTCHA_CODES:
        print(f"\nStopped: {BLOCK_CODES.get(code, 'captcha required')}.")
        print("- do not retry and do not look for a way around it: finish the verification in a browser.")
        return EXIT_CAPTCHA
    if code in RISK_CODES:
        print(f"\nNot sent: code {code} ({payload.get('message')}) - risk control. {BLOCK_CODES.get(code, '')}")
        print("- the IP or fingerprint is cooling down; re-running now widens the block.")
        return EXIT_RISK
    if code != 0:
        print(f"\nNot sent: code {code} ({payload.get('message')}) - {BLOCK_CODES.get(code, 'see the Bilibili error list')}")
        return EXIT_NOT_SENT

    rpid = ((payload.get("data") or {}).get("rpid"))
    print(f"\nSend accepted, rpid {rpid}. Now verifying that it is actually visible...")
    sleeper(PUBLISH_DELAY)
    try:
        visible, tried = find_comment(http, oid, rpid, args.reply_to, sleeper)
    except Exception as error:  # noqa: BLE001 - verification must never mask the accepted send
        log(f"verification request failed: {error}")
        visible, tried = False, [f"verification request failed: {error}"]
    for line in tried:
        print(f"- checked {line}")
    if visible:
        print("Verified: the comment appears in a feed this client can read.")
        return EXIT_OK
    print("NOT verified: the send returned success but the comment is not readable back. "
          "This is what a hidden or shadow-limited comment looks like; do not assume it is live.")
    print("- it can also simply not be indexed in the two anonymous feeds checked above, or be pending "
          "review: the only claim that holds is 'accepted, not confirmed'.")
    return EXIT_UNVERIFIED


if __name__ == "__main__":
    try:
        raise SystemExit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        log("interrupted")
        raise SystemExit(130)
    except Exception as error:  # noqa: BLE001 - report the type instead of a bare traceback
        if os.environ.get("BILI_DEBUG"):
            traceback.print_exc()
        else:
            log(f"error: unexpected {type(error).__name__}: {error} "
                "(exit 7; set BILI_DEBUG=1 and re-run for the traceback)")
        raise SystemExit(EXIT_UNEXPECTED)
