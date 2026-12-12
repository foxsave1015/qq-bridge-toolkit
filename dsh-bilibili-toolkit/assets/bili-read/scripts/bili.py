#!/usr/bin/env python3
"""Bilibili read client: video metadata, danmaku, comments, subtitle text, search.

Standard library only. Read-only by design: this script never posts, likes, or edits.
Cookie-gated abilities (subtitle bodies) stay off unless you pass a cookie file.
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
    -403: "permission denied or a bad signature",
    -799: "too many requests",
    -509: "request flooded, slow down",
    62002: "video does not exist or is unavailable",
    62003: "video is not published yet",
}

MAX_RESPONSE_BYTES = 8 * 1024 * 1024


def log(message: str) -> None:
    print(message, file=sys.stderr)


def normalize_stdout() -> None:
    """Windows consoles default to a code page that mangles Chinese output."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass


def load_cookie(path: str | None) -> dict:
    """Read a `name=value; name2=value2` cookie string from a file. Never echo its contents."""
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
    # Report which cookies loaded without ever printing their values.
    log("cookie loaded from " + path + " (names: " + (", ".join(sorted(pairs)) or "none") + ")")
    return pairs


class Client:
    def __init__(self, cookie: dict, sleep: float):
        self.cookie = cookie
        self.sleep = sleep
        self._wbi_keys: tuple[str, str] | None = None
        self.headers = dict(BASE_HEADERS)
        if cookie:
            self.headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookie.items())

    def get(self, url: str, params: dict | None = None, raw_body: bool = False, allow=(0,)):
        """Fetch JSON, or raw text. `allow` lists non-zero codes that still carry usable data."""
        query = urllib.parse.urlencode(params or {})
        target = f"{url}?{query}" if query else url
        request = urllib.request.Request(target, headers=self.headers)
        time.sleep(self.sleep)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                body = response.read(MAX_RESPONSE_BYTES + 1)
                encoding = response.headers.get("Content-Encoding")
                status = response.status
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"HTTP {error.code} for {url}")
        except urllib.error.URLError as error:
            raise RuntimeError(f"network failure for {url}: {error.reason}")
        except Exception as error:  # noqa: BLE001 - surfaced to the caller as an actionable message
            raise RuntimeError(f"request failed for {url}: {error}")
        if len(body) > MAX_RESPONSE_BYTES:
            raise RuntimeError(f"response for {url} exceeds the {MAX_RESPONSE_BYTES} byte cap")
        if encoding == "gzip":
            body = gzip.decompress(body)
        elif encoding == "deflate":
            try:
                body = zlib.decompress(body)
            except zlib.error:
                body = zlib.decompress(body, -zlib.MAX_WBITS)
        if raw_body:
            return body.decode("utf-8", "replace")
        payload = json.loads(body.decode("utf-8", "replace"))
        code = payload.get("code")
        if code is not None and code not in tuple(allow):
            note = ERROR_NOTES.get(code, "")
            raise RuntimeError(f"code {code} ({payload.get('message')}) {note}".strip())
        data = payload.get("data")
        # A rejected WBI signature comes back as code 0 plus a v_voucher challenge, not an error code.
        if isinstance(data, dict) and data.get("v_voucher"):
            raise RuntimeError(f"risk control returned a v_voucher challenge on {url}; "
                               "the WBI signature was rejected or a device fingerprint is expected")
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
                raise RuntimeError("WBI keys unavailable from x/web-interface/nav")
        return self._wbi_keys

    def signed(self, params: dict) -> dict:
        """Append wts and w_rid per the WBI scheme. Keys rotate, so fetch once per run."""
        img_key, sub_key = self.wbi_keys()
        raw = img_key + sub_key
        if len(raw) < max(MIXIN_KEY_TAB) + 1:
            raise RuntimeError(f"WBI keys too short ({len(raw)} chars); cannot build a mixin key")
        mixin = "".join(raw[index] for index in MIXIN_KEY_TAB)[:32]
        payload = dict(params)
        payload["wts"] = int(time.time())
        clean = {key: value for key, value in payload.items() if key != "rid"}
        clean = {key: re.sub(r"[!'()*]", "", str(value)) for key, value in clean.items()}
        # Percent-encode like encodeURIComponent (%20 for spaces, uppercase hex), not form encoding.
        text = urllib.parse.urlencode(dict(sorted(clean.items())), quote_via=urllib.parse.quote)
        payload["w_rid"] = hashlib.md5((text + mixin).encode("utf-8")).hexdigest()
        return payload


def resolve_video(client: Client, bvid: str | None, aid: int | None) -> dict:
    params = {"bvid": bvid} if bvid else {"aid": aid}
    data = client.get("https://api.bilibili.com/x/web-interface/view", params)
    if not data:
        raise RuntimeError("video not found")
    return data


def truncate(text, limit: int) -> str:
    text = re.sub(r"\s+", " ", str(text)).strip()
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
    text = client.get(f"https://comment.bilibili.com/{cid}.xml", raw_body=True)
    root = ET.fromstring(text)
    items = []
    for node in root.iter("d"):
        attributes = (node.get("p") or "").split(",")
        items.append({
            "time": float(attributes[0]) if attributes else 0.0,
            "mode": attributes[1] if len(attributes) > 1 else "",
            "text": (node.text or "").strip(),
        })
    print(f"# Danmaku for cid {cid}: {len(items)} items")
    if not items:
        return 0
    print("\n## Distribution over the video")
    duration = float(data.get("duration") or 0) or (max(item["time"] for item in items) or 1)
    buckets = Counter(int(item["time"] // (duration / 10)) for item in items)
    for index in range(10):
        count = buckets.get(index, 0)
        start = int(index * duration / 10)
        print(f"- {start // 60:02d}:{start % 60:02d}-{(start + int(duration / 10)) // 60:02d}"
              f":{(start + int(duration / 10)) % 60:02d} {'#' * min(count, 60)} {count}")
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
        if not batch or cursor_end or not offset:
            break
        time.sleep(args.sleep)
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
        except RuntimeError as error:
            log(f"thread under rpid {row['rpid']} failed: {error}")
            continue
        count = (data.get("page") or {}).get("count")
        nested = [as_row(item) for item in (data.get("replies") or [])]
        print(f"- rpid {row['rpid']} ({truncate(row['message'], 50)}): {count} replies reported, "
              f"{len(nested)} fetched")
        for item in nested[:args.top]:
            print(f"    ↳ {item['name']}: {truncate(item['message'], args.max_chars)}")
        time.sleep(args.sleep)


def cmd_comments(client: Client, args) -> int:
    data = resolve_video(client, args.bvid, args.aid)
    aid = data.get("aid")
    stat = data.get("stat") or {}
    rows, pinned, pages, cursor_end = [], None, 0, False
    used, failures = None, []
    for url in ("https://api.bilibili.com/x/v2/reply/wbi/main", "https://api.bilibili.com/x/v2/reply/main"):
        label = url.split("/x/", 1)[1]
        try:
            rows, pinned, pages, cursor_end = collect_feed(client, url, aid, args)
            if rows:
                used = label
                break
        except RuntimeError as error:
            failures.append(f"{label}: {error}")
            log(f"{label} failed: {error}")
    if not rows:
        try:
            rows, pinned = collect_flat(client, aid, args)
            used = "x/v2/reply (flat, capped)"
        except RuntimeError as error:
            failures.append(f"x/v2/reply: {error}")

    print(f"# Comments fetched: {len(rows)} in {pages} page(s) from {used or 'no working endpoint'}")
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
    if args.threads:
        collect_threads(client, aid, rows, args)
    print("\n## What this endpoint can and cannot give you")
    print("- these runs are signed with WBI: an unsigned request returns only about 3 hot comments, "
          "while a signed one pages through 20 per page")
    print("- the feed is an ordering, not the whole tree: `is_end="
          f"{str(cursor_end).lower()}` after {pages} page(s), so deeper pages exist unless that is true")
    print("- availability of the two feeds varies with IP and risk state: one has been observed "
          "returning -403 where the other returns data, which is why both are tried")
    print("- keep --sleep at 1.5s or more: after a -352 or -412 the whole IP or device fingerprint is "
          "cooled down for a while, and retrying harder widens the block instead of clearing it")
    print("- nothing here evades risk control; if the endpoint blocks the run, report that to the user")
    return 0


def cmd_subtitles(client: Client, args) -> int:
    if not client.cookie:
        print("Subtitles need a logged-in cookie: pass --cookie-file with SESSDATA, or set BILI_COOKIE_FILE.")
        print("Unverified without one: the anonymous player response returns an empty subtitle list.")
        data = resolve_video(client, args.bvid, args.aid)
        subtitles = (data.get("subtitle") or {}).get("list") or []
        print(f"\nAuthor-offered subtitle languages for {data.get('bvid')}: "
              + (", ".join(f"{item.get('lan_doc')}[{item.get('lan')}]" for item in subtitles) or "none"))
        return 4
    data = resolve_video(client, args.bvid, args.aid)
    cid = args.cid or data.get("cid")
    player = client.get("https://api.bilibili.com/x/player/wbi/v2",
                        client.signed({"bvid": data.get("bvid"), "cid": cid}))
    subtitles = ((player or {}).get("subtitle") or {}).get("subtitles") or []
    if not subtitles:
        print("No subtitles in the logged-in player response (author turned them off, or none for this part).")
        return 4
    print(f"# Subtitles for {data.get('bvid')} cid {cid}")
    for item in subtitles:
        print(f"- {item.get('lan_doc')} [{item.get('lan')}] ai={item.get('ai_type')}")
    wanted = args.lang
    match = next((item for item in subtitles if wanted in (item.get("lan"), item.get("lan_doc"))), subtitles[0])
    url = match.get("subtitle_url") or ""
    if url.startswith("//"):
        url = "https:" + url
    if not url:
        print("\nThe entry carries no URL; AI subtitles may need an extra translation call.")
        return 4
    body = client.get(url, raw_body=True)
    payload = json.loads(body)
    lines = payload.get("body") or []
    print(f"\n## Transcript: {match.get('lan_doc')} ({len(lines)} lines)")
    shown = 0
    for line in lines:
        stamp = float(line.get("from") or 0)
        print(f"[{int(stamp // 60):02d}:{int(stamp % 60):02d}] {line.get('content', '').strip()}")
        shown += 1
        if shown >= args.max_lines:
            print(f"... {len(lines) - shown} lines not shown (--max-lines N)")
            break
    return 0


def cmd_search(client: Client, args) -> int:
    signed_url = "https://api.bilibili.com/x/web-interface/wbi/search/type"
    plain_url = "https://api.bilibili.com/x/web-interface/search/type"
    query = {"search_type": "video", "keyword": args.keyword, "page": args.page}
    try:
        data = client.get(signed_url, client.signed(query))
    except RuntimeError as error:
        log(f"signed search failed ({error}); retrying unsigned")
        data = client.get(plain_url, query)
    results = (data or {}).get("result") or []
    print(f"# Search {args.keyword!r}: {len(results)} results on page {args.page} "
          f"(estimate {(data or {}).get('numResults')})")
    for item in results[:args.top]:
        # This endpoint carries play/danmaku counts and duration at the top level, not under stat.
        play = item.get("play") if item.get("play") is not None else (item.get("stat") or {}).get("view")
        danmaku = (item.get("video_review") if item.get("video_review") is not None
                   else (item.get("stat") or {}).get("danmaku"))
        ident = item.get("bvid") or (f"aid{item.get('aid')}" if item.get("aid") else "(no id)")
        print(f"- {ident} | {truncate(strip_tags(item.get('title')), 100)} "
              f"| up {strip_tags(item.get('author'))} | play {play} | danmaku {danmaku} "
              f"| {item.get('duration') or '?'}")
    if len(results) > args.top:
        print(f"- ... {len(results) - args.top} more on this page (--top N)")
    if not results:
        print("- nothing matched; the search endpoint also returns an empty list under risk control, "
              "so retry once before concluding the keyword is empty")
    print("\n## Note")
    print("- highlight tags are stripped from titles; `author` is the uploader, not the search rank")
    return 0


def build_parser() -> argparse.ArgumentParser:
    """Shared display options work before or after the subcommand."""
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--cookie-file", default=argparse.SUPPRESS,
                        help="File holding a `name=value; ...` cookie string (SESSDATA unlocks subtitles).")
    shared.add_argument("--sleep", type=float, default=argparse.SUPPRESS,
                        help="Seconds between requests (default 1.5; lower it and you court -352/-412).")
    shared.add_argument("--top", type=int, default=argparse.SUPPRESS, help="Rows per section (default 15).")
    shared.add_argument("--max-chars", type=int, default=argparse.SUPPRESS,
                        help="Cell width for quoted text (default 160).")
    shared.add_argument("--format", choices=["md", "json"], default=argparse.SUPPRESS,
                        help="Output shape (default md).")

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
    return parser


def main(argv: list) -> int:
    normalize_stdout()
    parser = build_parser()
    args = parser.parse_args(argv)
    for name, value in (("cookie_file", os.environ.get("BILI_COOKIE_FILE")), ("sleep", 0.6), ("top", 15),
                        ("max_chars", 160), ("format", "md")):
        if not hasattr(args, name):
            setattr(args, name, value)
    if getattr(args, "bvid", None) is None and getattr(args, "aid", None) is None and args.command != "search":
        parser.error("pass --bvid or --aid")
    if getattr(args, "size", 20) > 49:
        args.size = 49

    client = Client(load_cookie(args.cookie_file), max(args.sleep, 0.1))
    handlers = {"view": cmd_view, "danmaku": cmd_danmaku, "comments": cmd_comments,
                "subtitles": cmd_subtitles, "search": cmd_search}
    try:
        return handlers[args.command](client, args)
    except RuntimeError as error:
        log(f"error: {error}")
        return 3


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
