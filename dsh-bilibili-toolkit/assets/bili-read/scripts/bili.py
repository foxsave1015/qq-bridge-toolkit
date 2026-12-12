#!/usr/bin/env python3
"""Bilibili read client: video metadata, danmaku, comments, subtitle text, search, uploader list.

Standard library only. Read-only by design: this script never posts, likes, or edits.
Cookie-gated abilities (subtitle bodies) stay off unless you pass a cookie file.

A failing run prints one locatable line (endpoint plus code) and a distinct exit code; it never
turns a refusal into an empty success and never prints a cookie value or a signed URL token.

Exit codes:
  0 success
  2 bad local configuration or arguments (cookie file unreadable or empty, missing --bvid/--aid/--mid)
  3 the endpoint answered with a non-zero code, or answered with something unreadable
  4 this capability needs data the run does not have (no cookie, no subtitles listed)
  5 risk control: -352 / -412 / -799 / -509, or code 0 carrying a v_voucher challenge
  6 transport failure: DNS, TLS, timeout, HTTP status, oversized response
  7 unexpected internal error (set BILI_DEBUG=1 to get the traceback)
 130 interrupted by the user (Ctrl-C)

argparse reports its own usage errors (unknown flag, missing required flag) with exit code 2.

Kept as one file on purpose: the skill ships a single script an agent runs or copies without installing
a package, so there is no import path to explain. The pieces are WBI signing (`sign_params`,
`Client.signed`), transport (`Client.get`, `decompress_body`, `describe`), and one `cmd_*` handler per
subcommand.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zlib
from collections import Counter

BASE_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
    "Referer": "https://www.bilibili.com/",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}

VIEW_URL = "https://api.bilibili.com/x/web-interface/view"

# WBI mixin table, per bilibili-API-collect docs/misc/sign/wbi.md (64 entries, max index 63).
MIXIN_KEY_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52,
]

ERROR_NOTES = {
    -101: "not logged in (some endpoints still return usable fields)",
    -352: "risk control: the request lacked a valid signature or looked automated",
    -412: "request blocked by risk control",
    -400: "bad request parameters",
    -403: "permission denied or a signature this endpoint does not accept",
    -404: "the target does not exist",
    -799: "too many requests",
    -509: "request flooded, slow down",
    62002: "video does not exist or is unavailable",
    62003: "video is not published yet",
}

# Codes that mean "this IP or device fingerprint is now cooling down", so more requests hurt.
RISK_CODES = frozenset({-352, -412, -799, -509})

MAX_RESPONSE_BYTES = 8 * 1024 * 1024
REQUEST_TIMEOUT = 30
# Measured on this endpoint set: the danmaku XML feed serves roughly the most recent ~1200 items.
DANMAKU_FEED_CAP = 1200
# Kept as the floor so a mistyped --sleep 0 cannot turn into a burst against a gated endpoint.
MIN_SLEEP = 0.1
DEFAULT_SLEEP = 1.5

EXIT_OK = 0
EXIT_CONFIG = 2
EXIT_API = 3
EXIT_UNAVAILABLE = 4
EXIT_RISK = 5
EXIT_TRANSPORT = 6
EXIT_UNEXPECTED = 7
EXIT_INTERRUPTED = 130

COOLDOWN_NOTE = ("after a risk-control code the whole IP or device fingerprint is cooled down for a "
                 "while: wait several minutes, keep --sleep at 1.5s or more, and do not retry in a loop "
                 "because retrying harder widens the block instead of clearing it")


def log(message: str) -> None:
    print(message, file=sys.stderr)


def normalize_stdout() -> None:
    """Windows consoles default to a code page that mangles Chinese output."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass


def describe(url: str) -> str:
    """Endpoint label for messages: host and path only.

    Query strings carry a WBI signature and, for subtitle bodies, an `auth_key` token, so echoing a
    full URL puts a usable credential into the session log. Only the path is ever printed.
    """
    parts = urllib.parse.urlsplit(url)
    path = parts.path or "/"
    if not parts.netloc:
        return url
    return path.lstrip("/") if parts.netloc == "api.bilibili.com" else f"{parts.netloc}{path}"


def snippet(body: bytes, limit: int = 160) -> str:
    """A short, single-line preview of a body that failed to parse."""
    return re.sub(r"\s+", " ", body.decode("utf-8", "replace"))[:limit]


class UsageError(Exception):
    """A local problem caught before any request is made: bad arguments, unreadable cookie file."""


class ApiError(RuntimeError):
    """The endpoint was reached but the answer is not usable. Carries the exit code to return.

    `url` and `code` stay on the object so a message can name the endpoint and the code instead of
    collapsing every failure into one generic error.
    """

    exit_code = EXIT_API

    def __init__(self, message: str, url: str | None = None, code=None, kind: str = "api"):
        super().__init__(message)
        self.url = url
        self.code = code
        self.kind = kind


class RiskControlError(ApiError):
    """A refusal that means the caller is being rate-limited or fingerprinted, not that data is missing."""

    exit_code = EXIT_RISK

    def __init__(self, message: str, url: str | None = None, code=None, kind: str = "risk"):
        super().__init__(message, url, code, kind)


class TransportError(ApiError):
    """DNS, TLS, timeout, HTTP status, or an oversized response: nothing was decided about the data."""

    exit_code = EXIT_TRANSPORT

    def __init__(self, message: str, url: str | None = None, code=None, kind: str = "transport"):
        super().__init__(message, url, code, kind)


def load_cookie(path: str | None) -> dict:
    """Read a `name=value; name2=value2` cookie string from a file. Never echo its contents."""
    if not path:
        return {}
    try:
        # utf-8-sig: an exported cookie file pasted from a browser often starts with a BOM, and a
        # "\ufeffSESSDATA" key silently fails to match later.
        with open(path, encoding="utf-8-sig") as handle:
            raw = handle.read().strip()
    except OSError as error:
        raise UsageError(f"cannot read cookie file {path}: {error.strerror or error}") from error
    pairs = {}
    for part in raw.split(";"):
        if "=" in part:
            key, value = part.split("=", 1)
            pairs[key.strip()] = value.strip()
    # Report which cookies loaded without ever printing their values.
    log("cookie loaded from " + path + " (names: " + (", ".join(sorted(pairs)) or "none") + ")")
    if not pairs:
        raise UsageError(f"cookie file {path} holds no `name=value` pairs")
    return pairs


def default_opener(request: urllib.request.Request, timeout: float):
    return urllib.request.urlopen(request, timeout=timeout)


def decompress_body(body: bytes, encoding: str | None, url: str) -> bytes:
    """Undo Content-Encoding, including a compressed body that arrives with no header to say so.

    `comment.bilibili.com/{cid}.xml` has been observed deflate-compressed, and some servers send raw
    deflate where zlib expects a header, or gzip where the header says deflate. Silently returning
    compressed bytes makes the JSON/XML parse below fail with a message nobody can act on.
    """
    if body[:2] == b"\x1f\x8b":
        try:
            return gzip.decompress(body)
        except (OSError, EOFError) as error:
            raise ApiError(f"{describe(url)} sent gzip bytes that could not be inflated: {error}",
                           url, kind="malformed") from error
    if encoding == "gzip":
        try:
            return gzip.decompress(body)
        except (OSError, EOFError) as error:
            raise ApiError(f"{describe(url)} declared gzip but the body is not a gzip stream: {error}",
                           url, kind="malformed") from error
    if encoding == "deflate" or body[:1] == b"\x78":
        try:
            return zlib.decompress(body)
        except zlib.error:
            try:
                return zlib.decompress(body, -zlib.MAX_WBITS)
            except zlib.error as error:
                raise ApiError(f"{describe(url)} sent deflate bytes that could not be inflated: {error}",
                               url, kind="malformed") from error
    return body


class Client:
    """JSON fetcher with WBI signing, request spacing, and error classes that name the endpoint.

    `opener` and `sleeper` are seams for the offline test suite: they are the only two things a test
    has to replace to exercise every path without a network.
    """

    def __init__(self, cookie: dict | None = None, sleep: float = DEFAULT_SLEEP,
                 opener=None, sleeper=None):
        self.cookie = dict(cookie or {})
        if sleep < MIN_SLEEP:
            log(f"warning: --sleep {sleep} is below the {MIN_SLEEP}s floor, using {MIN_SLEEP}s; "
                f"{COOLDOWN_NOTE}")
            sleep = MIN_SLEEP
        self.sleep = sleep
        # Explicit None checks: a recorder object that defines __len__ is falsy while empty, and
        # `or` would then silently swap the real transport and the real sleep back in.
        self.opener = default_opener if opener is None else opener
        self.sleeper = time.sleep if sleeper is None else sleeper
        self._wbi_keys: tuple[str, str] | None = None
        self.requests = 0
        self.headers = dict(BASE_HEADERS)
        if self.cookie:
            self.headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookie.items())

    def wait(self, seconds: float | None = None) -> None:
        self.sleeper(self.sleep if seconds is None else seconds)

    def get(self, url: str, params: dict | None = None, raw_body: bool = False, allow=(0,)):
        """Fetch JSON, or raw text. `allow` lists non-zero codes that still carry usable data."""
        query = urllib.parse.urlencode(params or {})
        target = f"{url}?{query}" if query else url
        request = urllib.request.Request(target, headers=self.headers)
        self.wait()
        self.requests += 1
        try:
            with self.opener(request, REQUEST_TIMEOUT) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
                encoding = response.headers.get("Content-Encoding")
        except urllib.error.HTTPError as error:
            raise TransportError(f"HTTP {error.code} from {describe(url)}: the endpoint answered with "
                                 "an error status, not with JSON", url, error.code, "http") from error
        except urllib.error.URLError as error:
            reason = getattr(error, "reason", error)
            raise TransportError(f"network failure for {describe(url)}: {reason}", url, kind="network") from error
        except (AssertionError, NotImplementedError):
            # A programming error (or a test harness refusing an unexpected request) must not be
            # dressed up as a network problem: it exits 7 with its own type named.
            raise
        except Exception as error:  # noqa: BLE001 - surfaced to the caller as an actionable message
            raise TransportError(f"request failed for {describe(url)}: {error}", url) from error
        if len(body) > MAX_RESPONSE_BYTES:
            raise TransportError(f"response from {describe(url)} exceeds the {MAX_RESPONSE_BYTES} byte cap",
                                 url, kind="size")
        body = decompress_body(body, encoding, url)
        if raw_body:
            return body.decode("utf-8", "replace")
        try:
            payload = json.loads(body.decode("utf-8", "replace"))
        except (UnicodeDecodeError, ValueError) as error:
            raise ApiError(f"{describe(url)} returned a body that is not JSON ({error}); "
                           f"start of body: {snippet(body)!r}. This is what an HTML risk-control or "
                           "login page looks like.", url, kind="malformed") from error
        if not isinstance(payload, dict):
            raise ApiError(f"{describe(url)} returned {type(payload).__name__}, not a JSON object",
                           url, kind="malformed")
        code = payload.get("code")
        if code is not None and code not in tuple(allow):
            note = ERROR_NOTES.get(code, "")
            message = f"{describe(url)}: code {code} ({payload.get('message')}) {note}".strip()
            if code in RISK_CODES:
                raise RiskControlError(f"{message}. {COOLDOWN_NOTE}", url, code)
            raise ApiError(message, url, code)
        data = payload.get("data")
        # A rejected WBI signature comes back as code 0 plus a v_voucher challenge, not an error code.
        # Reading it as "success with no rows" is the single easiest way to misreport a block.
        voucher = None
        if isinstance(data, dict):
            voucher = data.get("v_voucher")
        if voucher or payload.get("v_voucher"):
            raise RiskControlError(
                f"{describe(url)}: code 0 with a v_voucher challenge. The WBI signature was rejected "
                "or a device fingerprint is expected. Treat this as a refusal, not as an empty result. "
                + COOLDOWN_NOTE, url, "v_voucher")
        return data

    def wbi_keys(self) -> tuple[str, str]:
        if self._wbi_keys is None:
            # nav answers -101 for an anonymous caller but still publishes the rotating keys.
            data = self.get("https://api.bilibili.com/x/web-interface/nav", allow=(0, -101)) or {}
            image = data.get("wbi_img") or {}
            self._wbi_keys = (
                image.get("img_url", "").rsplit("/", 1)[-1].split(".", 1)[0],
                image.get("sub_url", "").rsplit("/", 1)[-1].split(".", 1)[0],
            )
            if not all(self._wbi_keys):
                raise ApiError("WBI keys unavailable from x/web-interface/nav: the response carried no "
                               "wbi_img URLs, so the rotating keys could not be derived")
        return self._wbi_keys

    def signed(self, params: dict) -> dict:
        """Append wts and w_rid per the WBI scheme. Keys rotate, so fetch once per run."""
        img_key, sub_key = self.wbi_keys()
        raw = img_key + sub_key
        if len(raw) < max(MIXIN_KEY_TAB) + 1:
            raise ApiError(f"WBI keys too short ({len(raw)} chars); cannot build a mixin key")
        mixin = "".join(raw[index] for index in MIXIN_KEY_TAB)[:32]
        return sign_params(params, mixin, wts=int(time.time()))


def sign_params(params: dict, mixin: str, wts: int) -> dict:
    """Deterministic half of the WBI scheme: sorted, filtered, percent-encoded, then md5."""
    payload = dict(params)
    payload["wts"] = wts
    clean = {key: value for key, value in payload.items() if key != "rid"}
    clean = {key: re.sub(r"[!'()*]", "", str(value)) for key, value in clean.items()}
    # Percent-encode like encodeURIComponent (%20 for spaces, uppercase hex), not form encoding.
    text = urllib.parse.urlencode(dict(sorted(clean.items())), quote_via=urllib.parse.quote)
    payload["w_rid"] = hashlib.md5((text + mixin).encode("utf-8")).hexdigest()
    return payload


def resolve_video(client: Client, bvid: str | None, aid: int | None) -> dict:
    params = {"bvid": bvid} if bvid else {"aid": aid}
    data = client.get(VIEW_URL, params)
    if not data:
        raise ApiError(f"{describe(VIEW_URL)}: code 0 with no data for {bvid or aid}. The id does not "
                       "exist, was deleted, or is not visible to this region", VIEW_URL, 0)
    return data


def truncate(text, limit: int) -> str:
    text = re.sub(r"\s+", " ", str(text)).strip()
    if limit <= 3:
        return text[:max(limit, 0)]
    return text if len(text) <= limit else text[: limit - 3] + "..."


def strip_tags(text) -> str:
    """Search results arrive with <em> highlight markup around matched words."""
    return re.sub(r"<[^>]+>", "", str(text or ""))


def ngram_counts(texts: list, top: int) -> list:
    """Crude CJK-friendly keyword signal: character bigrams, since no segmenter is bundled."""
    counter = Counter()
    for text in texts:
        cleaned = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", " ", text)
        for chunk in cleaned.split():
            if re.search(r"[\u4e00-\u9fff]", chunk):
                counter.update(chunk[i:i + 2] for i in range(len(chunk) - 1))
            elif len(chunk) > 2:
                counter[chunk.lower()] += 1
    return [(word, count) for word, count in counter.most_common(top) if count > 1]


def report_words(texts: list, top: int) -> None:
    words = ngram_counts(texts, top)
    if words:
        print("\n## Recurring keywords (character bigrams, not segmented)")
        print("- " + ", ".join(f"{word}({count})" for word, count in words))


def cmd_view(client: Client, args) -> int:
    data = resolve_video(client, args.bvid, args.aid)
    stat = data.get("stat") or {}
    owner = data.get("owner") or {}
    print(f"# {truncate(data.get('title'), 160)}")
    print(f"- bvid: {data.get('bvid')} | aid: {data.get('aid')} | cid: {data.get('cid')}")
    print(f"- up: {owner.get('name')} (mid {owner.get('mid')}) | published: "
          f"{time.strftime('%Y-%m-%d %H:%M', time.localtime(data.get('pubdate') or 0))}")
    print(f"- duration: {data.get('duration')}s | parts: {data.get('videos')} | tid: {data.get('tid')}")
    print(f"- stats: view {stat.get('view')}, danmaku {stat.get('danmaku')}, reply {stat.get('reply')}, "
          f"favorite {stat.get('favorite')}, coin {stat.get('coin')}, like {stat.get('like')}")
    if args.description:
        print(f"- desc: {truncate(data.get('desc'), args.max_chars)}")

    pages = data.get("pages") or []
    if len(pages) > 1:
        print("\n## Parts")
        for page in pages[:args.top]:
            print(f"- p{page.get('page')} cid={page.get('cid')} {truncate(page.get('part'), 80)} ({page.get('duration')}s)")
        if len(pages) > args.top:
            print(f"- ... {len(pages) - args.top} more parts (--top N)")

    subtitles = (data.get("subtitle") or {}).get("list") or []
    print("\n## Subtitles offered by the author")
    if not subtitles:
        print("- none listed (the author turned subtitles off, or the video has none)")
    for item in subtitles:
        print(f"- {item.get('lan_doc')} [{item.get('lan')}] id={item.get('id')} ai={item.get('ai_type')} "
              f"url={'present' if item.get('subtitle_url') else 'empty: needs a logged-in request'}")
    if args.format == "json":
        print("\n" + json.dumps({"cid": data.get("cid"), "aid": data.get("aid"), "stat": stat},
                                ensure_ascii=False, indent=2))
    return 0


def cmd_danmaku(client: Client, args) -> int:
    data = resolve_video(client, args.bvid, args.aid)
    cid = args.cid or data.get("cid")
    xml_url = f"https://comment.bilibili.com/{cid}.xml"
    text = client.get(xml_url, raw_body=True)
    head = text.lstrip()
    if head[:15].lower().startswith("<!doctype html") or head[:5].lower() == "<html":
        raise ApiError(f"{describe(xml_url)} served an HTML page instead of danmaku XML: this is what a "
                       "risk-control or login interstitial looks like on this endpoint", xml_url,
                       kind="malformed")
    try:
        root = ET.fromstring(text)
    except ET.ParseError as error:
        raise ApiError(f"{describe(xml_url)}: the body is not parseable XML ({error}); the endpoint may "
                       "have served an HTML page instead of danmaku", xml_url, kind="malformed") from error
    items, malformed = [], 0
    for node in root.iter("d"):
        attributes = (node.get("p") or "").split(",")
        try:
            moment = float(attributes[0])
        except (ValueError, IndexError):
            # A malformed timestamp must not discard the whole feed; keep the text, count the gap.
            moment, malformed = 0.0, malformed + 1
        items.append({
            "time": moment,
            "mode": attributes[1] if len(attributes) > 1 else "",
            "text": (node.text or "").strip(),
        })
    reported = (data.get("stat") or {}).get("danmaku")
    print(f"# Danmaku for cid {cid}: {len(items)} items")
    if malformed:
        print(f"- {malformed} item(s) had an unparsable timestamp and are filed at 00:00")
    if len(items) >= DANMAKU_FEED_CAP:
        print(f"- feed cap: this endpoint serves at most about {DANMAKU_FEED_CAP} items per cid, so "
              f"these {len(items)} are a sample of the {reported or 'unknown'} danmaku the video reports, "
              "not the whole set")
        log(f"warning: danmaku feed is capped near {DANMAKU_FEED_CAP}; fetched {len(items)} of a "
            f"reported {reported}")
    if not items:
        print("- this cid has no danmaku in the feed (part 1 is the default; pass --cid for another part)")
        return 0
    print("\n## Distribution over the video")
    duration = float(data.get("duration") or 0) or (max(item["time"] for item in items) or 1)
    step = max(duration / 10, 1.0)
    buckets = Counter(min(int(item["time"] // step), 9) for item in items)
    for index in range(10):
        count = buckets.get(index, 0)
        start = int(index * step)
        print(f"- {start // 60:02d}:{start % 60:02d}-{(start + int(step)) // 60:02d}"
              f":{(start + int(step)) % 60:02d} {'#' * min(count, 60)} {count}")
    repeated = Counter(item["text"] for item in items if len(item["text"]) > 1)
    print("\n## Most repeated")
    for text_item, count in repeated.most_common(args.top):
        print(f"- {count}x {truncate(text_item, args.max_chars)}")
    print("\n## Sample, in time order")
    for item in items[:args.top]:
        stamp = f"{int(item['time'] // 60):02d}:{int(item['time'] % 60):02d}"
        print(f"- {stamp} {truncate(item['text'], args.max_chars)}")
    if len(items) > args.top:
        print(f"- ... {len(items) - args.top} more danmaku not shown (raise --top, or --format json)")
    if args.format == "json":
        print("\n" + json.dumps(items[:500], ensure_ascii=False))
        if len(items) > 500:
            log(f"json limited to the first 500 of {len(items)} danmaku")
    report_words([item["text"] for item in items], args.top)
    return 0


def as_row(item) -> dict:
    return {
        "rpid": item.get("rpid"),
        "name": (item.get("member") or {}).get("uname"),
        "message": (item.get("content") or {}).get("message", "").strip(),
        "likes": item.get("like", 0),
        "reply_count": item.get("rcount", 0),
    }


def collect_feed(client, url, aid, args):
    """Walk the signed lazy-loading comment feed. Returns (rows, pinned, pages, cursor_end)."""
    rows, offset, pages, pinned = [], "", 0, None
    cursor_end = False
    while pages < max(args.pages, 1):
        params = {"type": 1, "oid": aid, "mode": 2 if args.new else 3}
        if offset:
            params["pagination_str"] = json.dumps({"offset": offset}, separators=(",", ":"))
        data = client.get(url, client.signed(params)) or {}
        batch = data.get("replies") or []
        pinned = pinned or ((data.get("upper") or {}).get("top"))
        rows.extend(as_row(item) for item in batch)
        pages += 1
        cursor = data.get("cursor") or {}
        cursor_end = bool(cursor.get("is_end"))
        offset = (cursor.get("pagination_reply") or {}).get("next_offset") or ""
        if not batch:
            break  # an empty page ends the walk: the server served nothing more, not a hidden remainder
        if cursor_end:
            break  # the server says the ordering is exhausted
        if not offset:
            log(f"{describe(url)}: cursor.is_end is false but no next_offset was served, so the walk "
                "stopped early and deeper pages may exist")
            break
    return rows, pinned, pages, cursor_end


def collect_flat(client, aid, args):
    """Last resort: the flat endpoint, which only yields a handful of hot comments unsigned."""
    data = client.get("https://api.bilibili.com/x/v2/reply",
                      {"type": 1, "oid": aid, "pn": 1, "ps": min(args.size, 49), "sort": 2}) or {}
    rows = [as_row(item) for item in (data.get("replies") or [])]
    return rows, ((data.get("upper") or {}).get("top"))


def collect_threads(client, aid, rows, args) -> None:
    """Read the reply floor under the busiest comments; anonymous plus a signature is enough."""
    busiest = [row for row in rows if row.get("rpid") and row.get("reply_count")][:args.threads]
    if not busiest:
        return
    print("\n## Reply threads under the busiest comments")
    for row in busiest:
        try:
            data = client.get("https://api.bilibili.com/x/v2/reply/reply",
                              client.signed({"type": 1, "oid": aid, "root": row["rpid"], "next": 1,
                                             "ps": min(args.size, 20), "level": 1})) or {}
        except ApiError as error:
            log(f"thread under rpid {row['rpid']} failed: {error}")
            if isinstance(error, RiskControlError):
                log(f"stopping the reply-floor walk: {COOLDOWN_NOTE}")
                return
            continue
        count = (data.get("page") or {}).get("count")
        nested = [as_row(item) for item in (data.get("replies") or [])]
        print(f"- rpid {row['rpid']} ({truncate(row['message'], 50)}): {count} replies reported, "
              f"{len(nested)} fetched")
        for item in nested[:args.top]:
            print(f"    ↳ {item['name']}: {truncate(item['message'], args.max_chars)}")


def cmd_comments(client: Client, args) -> int:
    data = resolve_video(client, args.bvid, args.aid)
    aid = data.get("aid")
    stat = data.get("stat") or {}
    rows, pinned, pages, cursor_end = [], None, 0, False
    used, failures = None, []
    stop_code = None
    for url in ("https://api.bilibili.com/x/v2/reply/wbi/main", "https://api.bilibili.com/x/v2/reply/main"):
        label = describe(url)
        try:
            rows, pinned, pages, cursor_end = collect_feed(client, url, aid, args)
            if rows:
                used = label
                break
        except RiskControlError as error:
            # A risk-control refusal is a reason to stop, not to try the sibling feed.
            failures.append(f"{label}: {error}")
            log(f"{label} refused: {error}")
            stop_code = error.exit_code
            break
        except ApiError as error:
            failures.append(f"{label}: {error}")
            log(f"{label} failed: {error}")
    if stop_code is None and not rows:
        try:
            rows, pinned = collect_flat(client, aid, args)
            used = "x/v2/reply (flat, capped)"
        except RiskControlError as error:
            failures.append(f"x/v2/reply: {error}")
            stop_code = error.exit_code
        except ApiError as error:
            failures.append(f"x/v2/reply: {error}")

    status = used or "no working endpoint"
    print(f"# Comments fetched: {len(rows)} in {pages} page(s) from {status}")
    print(f"  the video reports {stat.get('reply')} replies total")
    if pinned:
        print("\n## Pinned by the uploader")
        print(f"- {truncate((pinned.get('content') or {}).get('message'), args.max_chars)}")
    if failures:
        print("\n## Endpoints that did not answer")
        for failure in failures:
            print(f"- {failure}")
    top_items = sorted(rows, key=lambda item: item["likes"], reverse=True)[:args.top]
    print("\n## Highest-liked")
    for item in top_items:
        print(f"- [{item['likes']} likes, {item['reply_count']} replies] {item['name']}: "
              f"{truncate(item['message'], args.max_chars)}")
    if args.format == "json":
        print("\n" + json.dumps(rows, ensure_ascii=False))
    if rows:
        report_words([item["message"] for item in rows], args.top)
    if args.threads and rows:
        collect_threads(client, aid, rows, args)
    print("\n## What this endpoint can and cannot give you")
    print("- these runs are signed with WBI: an unsigned request returns only about 3 hot comments, "
          "while a signed one pages through 20 per page")
    print("- the feed is an ordering, not the whole tree: `is_end="
          f"{str(cursor_end).lower()}` after {pages} page(s), so deeper pages exist unless that is true")
    print("- availability of the two feeds varies with IP and risk state: one has been observed "
          "returning -403 where the other returns data, which is why both are tried")
    print(f"- keep --sleep at {DEFAULT_SLEEP}s or more: {COOLDOWN_NOTE}")
    print("- nothing here evades risk control; if the endpoint blocks the run, report that to the user")
    if not rows and stop_code is not None:
        log(f"error: no comments could be fetched; every attempt was refused (exit {stop_code})")
        return stop_code
    if not rows and failures:
        log(f"error: no comments could be fetched; {len(failures)} endpoint attempt(s) failed "
            f"(exit {EXIT_API}). A video with zero replies reports the same empty list, so check the "
            "reported reply count above before concluding anything.")
        return EXIT_API
    return 0


def cmd_subtitles(client: Client, args) -> int:
    if not client.cookie:
        print("Subtitles need a logged-in cookie: pass --cookie-file with SESSDATA, or set BILI_COOKIE_FILE.")
        print("Unverified without one: the anonymous player response returns an empty subtitle list.")
        data = resolve_video(client, args.bvid, args.aid)
        subtitles = (data.get("subtitle") or {}).get("list") or []
        print(f"\nAuthor-offered subtitle languages for {data.get('bvid')}: "
              + (", ".join(f"{item.get('lan_doc')}[{item.get('lan')}]" for item in subtitles) or "none"))
        return EXIT_UNAVAILABLE
    data = resolve_video(client, args.bvid, args.aid)
    cid = args.cid or data.get("cid")
    player = client.get("https://api.bilibili.com/x/player/wbi/v2",
                        client.signed({"bvid": data.get("bvid"), "cid": cid}))
    subtitles = ((player or {}).get("subtitle") or {}).get("subtitles") or []
    if not subtitles:
        print("No subtitles in the logged-in player response (author turned them off, or none for this part).")
        print("- an anonymous request also lists zero, so this says the author has none for this cid")
        return EXIT_UNAVAILABLE
    print(f"# Subtitles for {data.get('bvid')} cid {cid}")
    for item in subtitles:
        print(f"- {item.get('lan_doc')} [{item.get('lan')}] ai={item.get('ai_type')}")
    wanted = args.lang
    match = next((item for item in subtitles if wanted in (item.get("lan"), item.get("lan_doc"))), subtitles[0])
    url = match.get("subtitle_url") or ""
    if url.startswith("//"):
        url = "https:" + url
    if not url:
        print(f"\nThe {match.get('lan_doc')} entry carries no URL even with a cookie; the player response "
              "is the only place AI subtitles are announced, so re-run for another cid or language.")
        return EXIT_UNAVAILABLE
    body = client.get(url, raw_body=True)
    try:
        payload = json.loads(body)
    except ValueError as error:
        raise ApiError(f"{describe(url)}: the subtitle body is not JSON ({error}); the signed "
                       "auth_key link may have expired between listing and fetching", url,
                       kind="malformed") from error
    lines = payload.get("body") or []
    print(f"\n## Transcript: {match.get('lan_doc')} ({len(lines)} lines)")
    if not lines:
        print("- the transcript body is empty")
        return EXIT_UNAVAILABLE
    shown = 0
    for line in lines:
        stamp = float(line.get("from") or 0)
        print(f"[{int(stamp // 60):02d}:{int(stamp % 60):02d}] {line.get('content', '').strip()}")
        shown += 1
        if shown >= args.max_lines:
            print(f"... {len(lines) - shown} lines not shown (--max-lines N)")
            break
    return 0


def search_row(item) -> dict:
    """This endpoint carries play/danmaku counts and duration at the top level, not under stat."""
    play = item.get("play") if item.get("play") is not None else (item.get("stat") or {}).get("view")
    danmaku = (item.get("video_review") if item.get("video_review") is not None
               else (item.get("stat") or {}).get("danmaku"))
    return {
        "bvid": item.get("bvid") or (f"aid{item.get('aid')}" if item.get("aid") else None),
        "aid": item.get("aid"),
        "title": strip_tags(item.get("title")),
        "title_highlighted": item.get("title"),
        "author": strip_tags(item.get("author")),
        "play": play,
        "danmaku": danmaku,
        "duration": item.get("duration"),
        "pubdate": item.get("pubdate"),
    }


def cmd_search(client: Client, args) -> int:
    signed_url = "https://api.bilibili.com/x/web-interface/wbi/search/type"
    plain_url = "https://api.bilibili.com/x/web-interface/search/type"
    query = {"search_type": "video", "keyword": args.keyword, "page": args.page}
    data, used, failures, risk_hit = None, None, [], False
    try:
        data = client.get(signed_url, client.signed(query))
        used = describe(signed_url)
    except RiskControlError as error:
        # A signed search refusal means this IP is already being watched: firing an unsigned request at
        # the sibling endpoint widens the block instead of working around it.
        failures.append(f"{describe(signed_url)}: {error}")
        risk_hit = True
        log(f"signed search refused, not retrying unsigned: {error}")
    except ApiError as error:
        failures.append(f"{describe(signed_url)}: {error}")
        log(f"signed search failed ({error}); retrying unsigned")
    if data is None and not risk_hit:
        try:
            data = client.get(plain_url, query)
            used = describe(plain_url)
        except ApiError as error:
            failures.append(f"{describe(plain_url)}: {error}")
    rows = [search_row(item) for item in ((data or {}).get("result") or [])]
    warnings = []
    if data is not None and not rows:
        warnings.append("an empty result list can also mean risk control: retry once, later, before "
                        "concluding the keyword is empty")
    if failures:
        warnings.extend(failures)
    if args.format == "json":
        # Stable shape: stdout holds exactly one JSON document, diagnostics go to stderr.
        document = {
            "ok": data is not None,
            "command": "search",
            "endpoint": used,
            "keyword": args.keyword,
            "page": args.page,
            "estimated_total": (data or {}).get("numResults"),
            "count": len(rows),
            "results": rows,
            "warnings": warnings,
        }
        print(json.dumps(document, ensure_ascii=False, indent=2))
        return EXIT_OK if data is not None else (EXIT_RISK if risk_hit else EXIT_API)
    if data is None:
        print("# Search failed")
        for failure in failures:
            print(f"- {failure}")
        log(f"error: both search endpoints refused the query (exit {EXIT_RISK if risk_hit else EXIT_API})")
        return EXIT_RISK if risk_hit else EXIT_API
    print(f"# Search {args.keyword!r}: {len(rows)} results on page {args.page} "
          f"(estimate {(data or {}).get('numResults')}) via {used}")
    for item in rows[:args.top]:
        print(f"- {item['bvid'] or '(no id)'} | {truncate(item['title'], 100)} "
              f"| up {item['author']} | play {item['play']} | danmaku {item['danmaku']} "
              f"| {item['duration'] or '?'}")
    if len(rows) > args.top:
        print(f"- ... {len(rows) - args.top} more on this page (--top N)")
    if not rows:
        print("- nothing matched; the search endpoint also returns an empty list under risk control, "
              "so retry once before concluding the keyword is empty")
    print("\n## Note")
    print("- highlight tags are stripped from titles; `author` is the uploader, not the search rank")
    return EXIT_OK


SPACE_ARC_URL = "https://api.bilibili.com/x/space/wbi/arc/search"
SPACE_ARC_NOTE = ("x/space/wbi/arc/search is a known high risk-control endpoint: a WBI signature and a "
                  "fresh buvid3 alone have been observed returning -412 or -352. The browser also sends "
                  "device-fingerprint parameters (dm_img_list, dm_img_str, dm_cover_img_str), which this "
                  "client does not send and will not forge.")


def user_video_row(item) -> dict:
    published = item.get("created") or item.get("pubdate") or 0
    return {
        "bvid": item.get("bvid"),
        "aid": item.get("aid"),
        "title": strip_tags(item.get("title")),
        "published_epoch": published,
        "published_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(published)) if published else None,
        "play": item.get("play"),
        "comment": item.get("comment"),
        "danmaku": item.get("video_review"),
        "length_sec": item.get("length"),
    }


def fetch_space_page(client: Client, mid: int, page: int, args, counter: dict) -> dict:
    """One signed request for one page. Retries only transport failures, never a risk-control refusal."""
    params = client.signed({"mid": mid, "pn": page, "ps": args.ps, "order": args.order, "platform": "web"})
    attempts = max(args.retries, 0) + 1
    last = None
    for attempt in range(attempts):
        if attempt:
            log(f"retry {attempt}/{attempts - 1} after a transport failure on {describe(SPACE_ARC_URL)}")
        counter["requests"] += 1
        try:
            return client.get(SPACE_ARC_URL, params) or {}
        except TransportError as error:
            last = error
        # RiskControlError and ApiError are not retried: a refusal is a decision about this IP, and
        # repeating it is what turns a minute of cooldown into an hour of it.
    raise last


def cmd_user_videos(client: Client, args) -> int:
    """Uploader submission list. Bounded by design: one page by default, no silent retries."""
    mid = args.mid
    if mid is None:
        video = resolve_video(client, args.bvid, args.aid)
        mid = (video.get("owner") or {}).get("mid")
        if not mid:
            raise ApiError(f"{describe(VIEW_URL)} carried no owner.mid, so the uploader of "
                           f"{args.bvid or args.aid} cannot be resolved", VIEW_URL, 0)
        log(f"mid {mid} resolved from {video.get('bvid') or args.aid}")
    args.ps = min(max(args.ps, 1), 50)
    pages = min(max(args.pages, 1), 10)
    rows, total, fetched_pages, counter = [], None, 0, {"requests": 0}
    failure = None
    for index in range(pages):
        try:
            data = fetch_space_page(client, mid, args.pn + index, args, counter)
        except ApiError as error:
            failure = error
            break
        batch = ((data.get("list") or {}).get("vlist")) or []
        page_info = data.get("page") or {}
        total = page_info.get("count", total)
        fetched_pages += 1
        rows.extend(user_video_row(item) for item in batch)
        if not batch:
            break
        if index + 1 < pages:
            client.wait()
    classification = "ok"
    if failure is not None:
        if isinstance(failure, RiskControlError):
            classification = "risk-control"
        elif isinstance(failure, TransportError):
            classification = "transport"
        elif failure.code == -400:
            classification = "bad-parameters"
        else:
            classification = "endpoint-refused"
    elif not rows:
        classification = "empty" if not total else "empty-with-a-nonzero-count"

    if args.format == "json":
        document = {
            "ok": failure is None and classification in ("ok", "empty"),
            "command": "user-videos",
            "endpoint": describe(SPACE_ARC_URL),
            "mid": mid,
            "pages_fetched": fetched_pages,
            "requests_to_endpoint": counter["requests"],
            "requests_this_run": client.requests,
            "reported_total": total,
            "count": len(rows),
            "classification": classification,
            "videos": rows,
        }
        if failure is not None:
            document["error"] = str(failure)
            document["exit_code"] = failure.exit_code
        print(json.dumps(document, ensure_ascii=False, indent=2))
        return EXIT_OK if classification in ("ok", "empty") else failure.exit_code

    print(f"# Videos by mid {mid} via {describe(SPACE_ARC_URL)}")
    print(f"- fetched: {len(rows)} across {fetched_pages} page(s); endpoint reports {total} total")
    if classification == "risk-control":
        print(f"- FAILED: risk control refused this request ({failure}).")
        print(f"- {SPACE_ARC_NOTE}")
        print(f"- requests to {describe(SPACE_ARC_URL)}: {counter['requests']}; total this run: "
              f"{client.requests}. The client did not retry automatically: a refusal is a decision "
              "about this IP, not a transient error.")
        print(f"- cooldown: wait several minutes before re-running, and keep --sleep at "
              f"{DEFAULT_SLEEP}s or above; {COOLDOWN_NOTE}")
        print("- this subcommand is expected to fail from time to time and is not a reliable capability; "
              "report the refusal instead of trying harder.")
    elif classification == "transport":
        print(f"- FAILED: the request never got a usable answer ({failure}).")
        print(f"- requests to {describe(SPACE_ARC_URL)}: {counter['requests']}; use --retries 1 if the "
              "network itself is flaky (that flag only ever covers transport failures).")
    elif classification == "endpoint-refused":
        print(f"- FAILED: the endpoint answered with an error code ({failure}).")
    elif classification == "bad-parameters":
        print(f"- FAILED: the endpoint rejected the parameters ({failure}); check that mid {mid} exists.")
    elif classification == "empty":
        print("- EMPTY: the endpoint answered successfully with no videos. That means mid has no "
              "submissions in this ordering, or hides them; it is not a block.")
    elif classification == "empty-with-a-nonzero-count":
        print(f"- ANOMALY: the endpoint reports {total} videos but served an empty list. Under risk "
              "control an empty vlist is not trustworthy; treat this as unavailable, not as zero uploads.")
    else:
        print("\n## Submissions")
        for row in rows[:args.top]:
            print(f"- {row['bvid']} | {truncate(row['title'], 100)} | {row['published_utc']} "
                  f"| play {row['play']} | danmaku {row['danmaku']} | {row['length_sec']}s")
        if len(rows) > args.top:
            print(f"- ... {len(rows) - args.top} more in this page (--top N, or --format json)")
        print("\n## Note")
        print(f"- {SPACE_ARC_NOTE}")
    if failure is not None:
        log(f"error: user-videos failed ({classification}, exit {failure.exit_code}): {failure}")
        return failure.exit_code
    if classification == "empty-with-a-nonzero-count":
        log(f"error: user-videos returned an empty list while reporting {total} videos (exit {EXIT_API})")
        return EXIT_API
    return EXIT_OK


def build_parser() -> argparse.ArgumentParser:
    """Shared display options work before or after the subcommand."""
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--cookie-file", default=argparse.SUPPRESS,
                        help="File holding a `name=value; ...` cookie string (SESSDATA unlocks subtitles).")
    shared.add_argument("--sleep", type=float, default=argparse.SUPPRESS,
                        help=f"Seconds before each request (default {DEFAULT_SLEEP}; lower it and you court -352/-412).")
    shared.add_argument("--top", type=int, default=argparse.SUPPRESS, help="Rows per section (default 15).")
    shared.add_argument("--max-chars", type=int, default=argparse.SUPPRESS,
                        help="Cell width for quoted text (default 160).")
    shared.add_argument("--format", choices=["md", "json"], default=argparse.SUPPRESS,
                        help="Output shape (default md). For search and user-videos, json writes one "
                             "JSON document to stdout and moves the prose to stderr.")

    parser = argparse.ArgumentParser(description="Read Bilibili video data (read-only).", parents=[shared])
    sub = parser.add_subparsers(dest="command", required=True)

    def video_args(name, help_text):
        item = sub.add_parser(name, help=help_text, parents=[shared])
        item.add_argument("--bvid")
        item.add_argument("--aid", type=int)
        return item

    view = video_args("view", "Metadata, parts, stats, subtitle availability")
    view.add_argument("--description", action="store_true", help="Include the (truncated) description")

    danmaku = video_args("danmaku", "Danmaku counts, hot moments, repeated lines")
    danmaku.add_argument("--cid", type=int, help="Part cid (default: the first part)")

    comments = video_args("comments", "Comments and reply threads, WBI-signed and paginated")
    comments.add_argument("--pages", type=int, default=3, help="Feed pages to walk, 20 comments each (default 3)")
    comments.add_argument("--size", type=int, default=10, help="Reply-floor page size, max 20 (default 10)")
    comments.add_argument("--new", action="store_true", help="Ask for chronological ordering instead of hot")
    comments.add_argument("--threads", type=int, default=2,
                          help="Reply floors to open under the busiest comments (default 2; 0 skips them)")

    subtitles = video_args("subtitles", "Fetch a subtitle transcript (needs a cookie)")
    subtitles.add_argument("--cid", type=int)
    subtitles.add_argument("--lang", default="zh-CN", help="Subtitle language code (default zh-CN)")
    subtitles.add_argument("--max-lines", type=int, default=400, help="Transcript lines to print (default 400)")

    search = sub.add_parser("search", help="Search videos by keyword", parents=[shared])
    search.add_argument("--keyword", required=True)
    search.add_argument("--page", type=int, default=1)

    user_videos = sub.add_parser("user-videos", parents=[shared],
                                 help="Uploader submission list (KNOWN HIGH risk-control endpoint, may be unavailable)")
    user_videos.add_argument("--mid", type=int, help="Uploader mid. Or pass --bvid/--aid to resolve it.")
    user_videos.add_argument("--bvid")
    user_videos.add_argument("--aid", type=int)
    user_videos.add_argument("--pn", type=int, default=1, help="First page number (default 1)")
    user_videos.add_argument("--pages", type=int, default=1,
                             help="Pages to walk in one run (default 1; max 10) — every page is a "
                                  "separate request to a gated endpoint")
    user_videos.add_argument("--ps", type=int, default=25, help="Rows per page, max 50 (default 25)")
    user_videos.add_argument("--order", choices=["pubdate", "click", "stitle"], default="pubdate",
                             help="Listing order (default pubdate)")
    user_videos.add_argument("--retries", type=int, default=0,
                             help="Extra attempts after a TRANSPORT failure only (default 0). A "
                                  "risk-control refusal is never retried.")
    return parser


def main(argv: list, client: Client | None = None, opener=None, sleeper=None) -> int:
    """Run one subcommand. `client`, `opener` and `sleeper` are the offline-test seams: passing an
    opener keeps a test on the CLI argument path (so `--sleep` and `--cookie-file` are exercised)
    without ever touching the network. Nothing about the command line changes."""
    normalize_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)
    for name, value in (("cookie_file", os.environ.get("BILI_COOKIE_FILE")), ("sleep", DEFAULT_SLEEP),
                        ("top", 15), ("max_chars", 160), ("format", "md")):
        if not hasattr(args, name):
            setattr(args, name, value)
    if args.command not in ("search", "user-videos"):
        if getattr(args, "bvid", None) is None and getattr(args, "aid", None) is None:
            parser.error("pass --bvid or --aid")
    if args.command == "user-videos" and args.mid is None \
            and args.bvid is None and args.aid is None:
        parser.error("pass --mid, or --bvid/--aid to resolve the uploader from a video")
    if getattr(args, "size", 20) > 49:
        args.size = 49

    handlers = {"view": cmd_view, "danmaku": cmd_danmaku, "comments": cmd_comments,
                "subtitles": cmd_subtitles, "search": cmd_search, "user-videos": cmd_user_videos}
    try:
        if client is None:
            client = Client(load_cookie(args.cookie_file), args.sleep, opener=opener, sleeper=sleeper)
        return handlers[args.command](client, args)
    except UsageError as error:
        log(f"error: {error} (exit {EXIT_CONFIG})")
        return EXIT_CONFIG
    except ApiError as error:
        log(f"error: {error} (exit {error.exit_code})")
        return error.exit_code
    except RuntimeError as error:  # handlers that raise the plain form still get a locatable line
        log(f"error: {error} (exit {EXIT_API})")
        return EXIT_API
    except KeyboardInterrupt:
        log(f"interrupted (exit {EXIT_INTERRUPTED}); a partially walked feed is not a complete result")
        return EXIT_INTERRUPTED
    except Exception as error:  # noqa: BLE001 - a stack trace helps nobody; the type and message do
        if os.environ.get("BILI_DEBUG"):
            traceback.print_exc()
        else:
            log(f"error: unexpected {type(error).__name__}: {error} (exit {EXIT_UNEXPECTED}; "
                "set BILI_DEBUG=1 and re-run for the traceback)")
        return EXIT_UNEXPECTED


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
