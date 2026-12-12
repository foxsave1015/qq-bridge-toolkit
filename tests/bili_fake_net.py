"""Offline scaffolding for the Bilibili skill tests: fake transport, canned payloads, no network.

Both the read client (`bili.py`) and the comment poster (`bili_post.py`) expose transport and sleeper
seams, so every branch — signing, compression, pagination, refusal codes, verification — is reachable
without a request leaving the machine. Nothing here contacts a server.
"""

from __future__ import annotations

import contextlib
import fnmatch
import hashlib
import importlib.util
import io
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import zlib
from pathlib import Path
from typing import NamedTuple

REPO_ROOT = Path(__file__).resolve().parents[1]
READ_SCRIPT = REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / "bili-read" / "scripts" / "bili.py"
POST_SCRIPT = REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / "bili-post" / "scripts" / "bili_post.py"

IMG_KEY = "7cd084941338484aae6adab3744a86ef42b8635e"
SUB_KEY = "4932caff0ff746eab6f01bf08b70ac45"

# A second, hand-written copy of the documented WBI mixin table: if someone edits the production
# table, the cross-check in bili_offline_test.py fails instead of quietly signing wrong requests.
MIXIN_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52,
]


def load_script(path: Path, module_name: str):
    """Import a skill script by file path: the two scripts share no package and must stay standalone.

    The source is compiled here instead of going through SourceFileLoader, because that loader writes a
    `__pycache__` next to the script — inside the package the bundle would then ship stray bytecode.
    """
    spec = importlib.util.spec_from_file_location(module_name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    code = compile(path.read_text(encoding="utf-8"), str(path), "exec")
    exec(code, module.__dict__)
    return module


# Belt and braces with the explicit compile() above: nothing this process imports should leave cached
# bytecode inside the package directory, because that is what the bundle ships.
sys.dont_write_bytecode = True

bili = load_script(READ_SCRIPT, "bili_read_client")
bili_post = load_script(POST_SCRIPT, "bili_post_client")

_REAL_URLOPEN = urllib.request.urlopen


def block_network() -> None:
    """Fail loudly if a test ever reaches a real transport instead of the injected fake one.

    Without this, a forgotten injection would silently talk to bilibili.com: the suite would be slow,
    nondeterministic, and would burn the user's IP against a risk-controlled endpoint.
    """
    def blocked(request, timeout=None, *args, **kwargs):
        url = getattr(request, "full_url", request)
        raise AssertionError(f"offline suite attempted a real request to {url}")

    urllib.request.urlopen = blocked


def restore_network() -> None:
    urllib.request.urlopen = _REAL_URLOPEN


_SAVED_ENV: dict = {}


def isolate_environment(names=("BILI_COOKIE_FILE", "BILI_DEBUG")) -> None:
    """Drop the host variables these scripts read, so a developer's own cookie file cannot change a result."""
    for name in names:
        _SAVED_ENV[name] = os.environ.pop(name, None)


def restore_environment() -> None:
    for name, value in _SAVED_ENV.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value


def mixin_from_keys(img_key: str, sub_key: str) -> str:
    raw = img_key + sub_key
    return "".join(raw[index] for index in MIXIN_TAB)[:32]


def reference_wbi_signature(params: dict, mixin: str, wts) -> str:
    """WBI signing re-derived from the documented steps, written independently of the client.

    Manual `k=v` joining with `urllib.parse.quote` rather than `urlencode(dict, quote_via=...)`, so a
    mistake in either implementation shows up as a mismatch.
    """
    cleaned = {key: re.sub(r"[!'()*]", "", str(value)) for key, value in params.items() if key != "rid"}
    cleaned["wts"] = str(wts)
    text = "&".join(f"{urllib.parse.quote(str(key))}={urllib.parse.quote(cleaned[key])}"
                    for key in sorted(cleaned))
    return hashlib.md5((text + mixin).encode("utf-8")).hexdigest()


class Result(NamedTuple):
    code: int
    stdout: str
    stderr: str

    @property
    def combined(self) -> str:
        return self.stdout + self.stderr

    def json(self) -> dict:
        """Parse stdout as one JSON document; a stdout polluted with prose fails the parse."""
        return json.loads(self.stdout)


def run(module, argv: list, **kwargs) -> Result:
    """Call a script's main() with its streams captured, treating argparse's SystemExit as the code."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            code = module.main(argv, **kwargs)
        except SystemExit as signal:
            code = signal.code if isinstance(signal.code, int) else 1
    return Result(code, out.getvalue(), err.getvalue())


class Sleeper:
    """Records every requested wait so `--sleep` can be verified without spending the time."""

    def __init__(self):
        self.values = []

    def __call__(self, seconds) -> None:
        self.values.append(seconds)

    def __len__(self) -> int:
        return len(self.values)


class FakeResponse:
    """The three things `Client.get` reads off a urllib response object."""

    def __init__(self, body: bytes, encoding: str | None = None, status: int = 200):
        self._body = body
        self.headers = {} if encoding is None else {"Content-Encoding": encoding}
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def read(self, size: int = -1) -> bytes:
        return self._body if size is None or size < 0 else self._body[:size]


class FakeNetwork:
    """Routes an endpoint path to a canned answer and records every request that was made.

    A route value may be a dict (encoded as JSON), str/bytes (raw body), a `(bytes, encoding)` tuple,
    an exception instance (raised), or a callable taking the request record and returning one of those.
    Any request with no route raises AssertionError instead of silently returning empty data: that is
    how the tests assert that a risk-control refusal stopped the client from hammering an endpoint.
    """

    def __init__(self, routes: dict | None = None):
        self.routes = dict(routes or {})
        self.calls = []

    def route(self, key: str, value) -> None:
        self.routes[key] = value

    def paths(self) -> list:
        return [f"{call['host']}{call['path']}" for call in self.calls]

    def hits(self, needle: str) -> int:
        return sum(1 for path in self.paths() if needle in path)

    def exact_hits(self, path: str) -> int:
        """Count by exact path: `/x/v2/reply` is a prefix of `/x/v2/reply/wbi/main`, so substring
        counting cannot tell the flat endpoint from the feeds."""
        return sum(1 for call in self.calls if call["path"] == path)

    def calls_for(self, needle: str) -> list:
        return [call for call in self.calls if needle in f"{call['host']}{call['path']}"]

    def _resolve(self, value, record):
        if callable(value):
            return self._resolve(value(record), record)
        if isinstance(value, BaseException):
            raise value
        if isinstance(value, tuple) and len(value) == 2 and isinstance(value[0], (bytes, str)):
            body = value[0].encode("utf-8") if isinstance(value[0], str) else value[0]
            return FakeResponse(body, encoding=value[1])
        if isinstance(value, dict):
            return FakeResponse(json.dumps(value, ensure_ascii=False).encode("utf-8"))
        if isinstance(value, str):
            return FakeResponse(value.encode("utf-8"))
        if isinstance(value, bytes):
            return FakeResponse(value)
        if isinstance(value, FakeResponse):
            return value
        raise AssertionError(f"route {record['path']!r} has an unusable canned value: {value!r}")

    def __call__(self, request, timeout):
        url = request.full_url
        parts = urllib.parse.urlsplit(url)
        record = {
            "url": url,
            "host": parts.netloc,
            "path": parts.path,
            "params": dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True)),
            "headers": {key.lower(): value for key, value in request.header_items()},
        }
        self.calls.append(record)
        candidates = (f"{parts.netloc}{parts.path}", parts.path, url)
        for key in candidates:
            if key in self.routes:
                return self._resolve(self.routes[key], record)
        for key in self.routes:
            if any(fnmatch.fnmatch(candidate, key) for candidate in candidates):
                return self._resolve(self.routes[key], record)
        raise AssertionError(
            f"unexpected request: {parts.netloc}{parts.path}?{parts.query} "
            f"(routed: {sorted(self.routes)})")


def http_error(url: str, code: int, message: str = "blocked") -> urllib.error.HTTPError:
    return urllib.error.HTTPError(url, code, message, hdrs={}, fp=None)


def url_error(reason: str = "Name or service not known") -> urllib.error.URLError:
    return urllib.error.URLError(reason)


# --------------------------------------------------------------------------- canned payloads

def nav(img_key: str = IMG_KEY, sub_key: str = SUB_KEY) -> dict:
    return {"code": 0, "message": "0", "data": {"wbi_img": {
        "img_url": f"https://i0.hdslb.com/bfs/face/{img_key}.png",
        "sub_url": f"https://i0.hdslb.com/bfs/feedadmin/{sub_key}.jpg"}}}


def comment_row(index: int, likes: int = 0, replies: int = 0, message: str | None = None) -> dict:
    return {
        "rpid": 1000 + index,
        "member": {"uname": f"user{index}"},
        "content": {"message": message if message is not None else f"comment number {index}"},
        "like": likes,
        "rcount": replies,
    }


def view(bvid: str = "BV1xx411c7mD", aid: int = 12345, cid: int = 67890, duration: int = 200,
         danmaku: int = 5000, reply: int = 2500, mid: int = 999, title: str = "测试视频 title") -> dict:
    return {"code": 0, "message": "0", "data": {
        "bvid": bvid, "aid": aid, "cid": cid, "duration": duration, "title": title,
        "videos": 1, "tid": 138, "pubdate": 1700000000, "desc": "description text",
        "owner": {"name": "uploader", "mid": mid},
        "stat": {"view": 100, "danmaku": danmaku, "reply": reply, "favorite": 1, "coin": 1, "like": 1},
        "pages": [{"page": 1, "cid": cid, "part": "p1", "duration": duration}],
        "subtitle": {"list": []},
    }}


def reply_feed(rows: list, is_end: bool = False, next_offset: str | None = None,
               top: dict | None = None) -> dict:
    cursor = {"is_end": is_end}
    if next_offset is not None:
        cursor["pagination_reply"] = {"next_offset": next_offset}
    return {"code": 0, "message": "0", "data": {
        "replies": rows, "cursor": cursor, "upper": {"top": top}, "config": {},
        "counts": {"reply": len(rows)}}}


def flat_feed(rows: list) -> dict:
    return {"code": 0, "message": "0", "data": {"replies": rows, "upper": {"top": None}}}


def space_page(videos: list, count: int, pn: int = 1) -> dict:
    return {"code": 0, "message": "0", "data": {
        "list": {"vlist": videos}, "page": {"count": count, "pn": pn, "ps": 25}}}


def space_video(index: int, created: int = 1700000000) -> dict:
    return {"bvid": f"BV1index{index}", "aid": 900 + index, "title": f"upload {index}",
            "created": created, "play": 10 * index, "comment": index, "video_review": index,
            "length": "3:00"}


def danmaku_xml(items: int = 3, step: float = 1.0, malformed: int = 0,
                text_factory=lambda index: f"dm {index}") -> bytes:
    nodes = [f'<d p="{index * step:.2f},1,25,16777215,0">{text_factory(index)}</d>'
             for index in range(items)]
    nodes += ['<d p="not-a-number,1,25,16777215,0">broken timestamp</d>'] * malformed
    return ('<?xml version="1.0" encoding="UTF-8"?><i>' + "".join(nodes) + "</i>").encode("utf-8")


def zlib_wrap(body: bytes) -> bytes:
    return zlib.compress(body)


def deflate_raw(body: bytes) -> bytes:
    compressor = zlib.compressobj(9, zlib.DEFLATED, -zlib.MAX_WBITS)
    return compressor.compress(body) + compressor.flush()


def gzip_wrap(body: bytes) -> bytes:
    import gzip as _gzip
    return _gzip.compress(body)
