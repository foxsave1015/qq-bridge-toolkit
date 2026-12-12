#!/usr/bin/env python3
"""Offline test suite for the bili-read client (`assets/bili-read/scripts/bili.py`).

No network access: every request goes through `bili_fake_net.FakeNetwork` and every wait through a
recording sleeper, so `--sleep` can be verified without spending the time. Running this file also runs
the poster suite (`bili_post_offline_test.py`).

From the repository root:
    python tests/bili_offline_test.py
    python -m unittest discover -s tests -p "*_test.py"
Any failure exits non-zero.
"""

from __future__ import annotations

import contextlib
import datetime
import io
import json
import os
import re
import shlex
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bili_fake_net  # noqa: E402
from bili_fake_net import (  # noqa: E402
    IMG_KEY, SUB_KEY, bili, comment_row, danmaku_xml, deflate_raw, flat_feed, gzip_wrap,
    http_error, mixin_from_keys, nav, reference_wbi_signature, reply_feed, run, Sleeper,
    space_page, space_video, url_error, view, zlib_wrap,
)
from bili_post_offline_test import FakeHttp  # noqa: E402

EXIT_OK, EXIT_CONFIG, EXIT_API, EXIT_UNAVAILABLE = 0, 2, 3, 4
EXIT_RISK, EXIT_TRANSPORT, EXIT_UNEXPECTED = 5, 6, 7

VIEW = "/x/web-interface/view"
NAV = "/x/web-interface/nav"
SEARCH_SIGNED = "/x/web-interface/wbi/search/type"
SEARCH_PLAIN = "/x/web-interface/search/type"
WBI_FEED = "/x/v2/reply/wbi/main"
PLAIN_FEED = "/x/v2/reply/main"
FLAT_FEED = "/x/v2/reply"
FLOOR_FEED = "/x/v2/reply/reply"
SPACE_ARC = "/x/space/wbi/arc/search"
XML_ROUTE = "comment.bilibili.com/67890.xml"
SUBTITLE_ROUTE = "aisubtitle.hdslb.com/bfs/ai_subtitle/prod/x"


def setUpModule():
    """Prove the suite is offline: any accidental real request raises instead of dialling out."""
    bili_fake_net.block_network()
    bili_fake_net.isolate_environment()


def tearDownModule():
    bili_fake_net.restore_environment()
    bili_fake_net.restore_network()


def iso_utc(epoch: int) -> str:
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class Harness(unittest.TestCase):
    """A route table, a request log, and a client wired to both."""

    def setUp(self):
        self.net_routes = {NAV: nav(), VIEW: view()}
        self.net = None
        self.sleeper = Sleeper()

    def route(self, key, value):
        self.net_routes[key] = value

    def client(self, cookie=None, sleep=0.2):
        self.net = bili_fake_net.FakeNetwork(self.net_routes)
        return bili.Client(dict(cookie or {}), sleep, opener=self.net, sleeper=self.sleeper)

    def go(self, argv, cookie=None, sleep=0.2):
        return run(bili, list(argv), client=self.client(cookie, sleep))

    def go_cli(self, argv, cookie_file=None, sleep_arg=None):
        """Run through main() with only the transport replaced, so shared CLI flags are exercised."""
        self.net = bili_fake_net.FakeNetwork(self.net_routes)
        argv = list(argv)
        if sleep_arg is not None:
            argv[0:0] = ["--sleep", str(sleep_arg)]
        if cookie_file:
            argv[0:0] = ["--cookie-file", cookie_file]
        return run(bili, argv, opener=self.net, sleeper=self.sleeper)

    def hits(self, path):
        return self.net.exact_hits(path)

    def params_of(self, path, index=0):
        calls = [call for call in self.net.calls if call["path"] == path]
        return calls[index]["params"]

    def cookie_file(self, text):
        handle = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
        handle.write(text)
        handle.close()
        self.addCleanup(os.unlink, handle.name)
        return handle.name


class TestTheSuiteIsOffline(Harness):
    def test_a_forgotten_injection_cannot_reach_the_network(self):
        previous = os.environ.pop("BILI_DEBUG", None)
        try:
            res = run(bili, ["--sleep", "0.11", "view", "--bvid", "BV1xx411c7mD"])
        finally:
            if previous is not None:
                os.environ["BILI_DEBUG"] = previous
        self.assertEqual(res.code, EXIT_UNEXPECTED)
        self.assertIn("offline suite attempted a real request", res.stderr)


class TestWbiSigning(Harness):
    """Signature parameter generation, checked against a second implementation of the scheme."""

    def test_mixin_table_is_a_permutation_of_64_indices(self):
        self.assertEqual(len(bili.MIXIN_KEY_TAB), 64)
        self.assertEqual(sorted(bili.MIXIN_KEY_TAB), list(range(64)))

    def test_signature_matches_an_independent_implementation(self):
        params = {"type": 1, "oid": 12345, "mode": 3, "keyword": "LLM agent 教程",
                  "web_location": 1550101}
        mixin = mixin_from_keys(IMG_KEY, SUB_KEY)
        signed = bili.sign_params(dict(params), mixin, wts=1702204169)
        self.assertEqual(signed["w_rid"], reference_wbi_signature(params, mixin, 1702204169))
        self.assertTrue(re.fullmatch(r"[0-9a-f]{32}", signed["w_rid"]))
        self.assertEqual(signed["wts"], 1702204169)

    def test_spaces_are_percent_encoded_not_plus_encoded(self):
        mixin = mixin_from_keys(IMG_KEY, SUB_KEY)
        with_space = bili.sign_params({"keyword": "a b"}, mixin, wts=1702204169)
        with_plus = bili.sign_params({"keyword": "a+b"}, mixin, wts=1702204169)
        self.assertEqual(with_space["w_rid"], reference_wbi_signature({"keyword": "a b"}, mixin, 1702204169))
        self.assertEqual(with_plus["w_rid"], reference_wbi_signature({"keyword": "a+b"}, mixin, 1702204169))
        self.assertNotEqual(with_space["w_rid"], with_plus["w_rid"])

    def test_filter_characters_are_stripped_before_signing(self):
        mixin = mixin_from_keys(IMG_KEY, SUB_KEY)
        self.assertEqual(bili.sign_params({"q": "a(b!c)*d"}, mixin, wts=1)["w_rid"],
                         bili.sign_params({"q": "abcd"}, mixin, wts=1)["w_rid"])

    def test_rid_is_excluded_from_the_signature_but_still_sent(self):
        mixin = mixin_from_keys(IMG_KEY, SUB_KEY)
        signed = bili.sign_params({"rid": 1333, "fnval": 16}, mixin, wts=1)
        self.assertEqual(signed["rid"], 1333)
        self.assertEqual(signed["w_rid"], reference_wbi_signature({"fnval": 16}, mixin, 1))

    def test_client_signed_uses_the_nav_keys_and_appends_wts(self):
        client = self.client()
        signed = client.signed({"type": 1, "oid": 12345, "mode": 3})
        self.assertEqual(client._wbi_keys, (IMG_KEY, SUB_KEY))
        self.assertIsInstance(signed["wts"], int)
        self.assertEqual(signed["w_rid"], reference_wbi_signature(
            {"type": 1, "oid": 12345, "mode": 3}, mixin_from_keys(IMG_KEY, SUB_KEY), signed["wts"]))

    def test_wbi_keys_are_fetched_once_and_cached(self):
        client = self.client()
        client.signed({"a": 1})
        client.signed({"a": 2})
        self.assertEqual(self.net.exact_hits(NAV), 1)

    def test_nav_without_wbi_keys_is_an_error_not_a_blank_signature(self):
        self.route(NAV, {"code": 0, "message": "0", "data": {}})
        self.route(FLAT_FEED, flat_feed([]))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("WBI keys unavailable", res.stderr)

    def test_truncated_keys_are_reported_locatably(self):
        self.route(NAV, {"code": 0, "data": {"wbi_img": {
            "img_url": "https://i0.hdslb.com/bfs/face/short.png",
            "sub_url": "https://i0.hdslb.com/bfs/feedadmin/short.jpg"}}})
        self.route(FLAT_FEED, flat_feed([]))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("WBI keys too short", res.stderr)


class TestVoucherRefusal(Harness):
    """`code 0 + v_voucher` is a refusal; reading it as an empty success is the worst failure mode."""

    @staticmethod
    def voucher(in_data=True):
        if in_data:
            return {"code": 0, "message": "0", "data": {"v_voucher": "voucher_abc123"}}
        return {"code": 0, "message": "0", "data": None, "v_voucher": "voucher_abc123"}

    def test_search_voucher_exits_risk_and_is_not_reported_as_zero_results(self):
        self.route(SEARCH_SIGNED, self.voucher())
        self.route(SEARCH_PLAIN, {"code": 0, "data": {"result": [comment_row(1)]}})
        res = self.go(["search", "--keyword", "x", "--format", "json"])
        self.assertEqual(res.code, EXIT_RISK)
        document = res.json()
        self.assertFalse(document["ok"])
        self.assertEqual(document["count"], 0)
        self.assertTrue(any("v_voucher" in warning for warning in document["warnings"]))
        self.assertNotIn("# Search", res.stdout)

    def test_voucher_does_not_trigger_an_unsigned_retry(self):
        self.route(SEARCH_SIGNED, self.voucher())
        self.route(SEARCH_PLAIN, {"code": 0, "data": {"result": []}})
        self.go(["search", "--keyword", "x"])
        self.assertEqual(self.hits(SEARCH_PLAIN), 0)

    def test_a_voucher_at_the_payload_level_is_also_a_refusal(self):
        self.route(SEARCH_SIGNED, self.voucher(in_data=False))
        res = self.go(["search", "--keyword", "x"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertIn("v_voucher", res.stderr)

    def test_feed_voucher_stops_the_endpoint_walk(self):
        self.route(WBI_FEED, self.voucher())
        self.route(PLAIN_FEED, reply_feed([comment_row(1)], is_end=True))
        self.route(FLAT_FEED, flat_feed([comment_row(2)]))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertEqual(self.hits(PLAIN_FEED), 0)
        self.assertEqual(self.hits(FLAT_FEED), 0)
        self.assertIn("refused", res.stderr)
        self.assertIn("v_voucher", res.stderr)

    def test_nav_voucher_surfaces_as_risk_control(self):
        self.route(NAV, self.voucher())
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertIn("x/web-interface/nav", res.stderr)


class TestDanmaku(Harness):
    def test_deflate_with_a_content_encoding_header(self):
        self.route(XML_ROUTE, (deflate_raw(danmaku_xml(5)), "deflate"))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD", "--top", "2"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("# Danmaku for cid 67890: 5 items", res.stdout)

    def test_zlib_body_with_no_content_encoding_header_at_all(self):
        self.route(XML_ROUTE, (zlib_wrap(danmaku_xml(4)), None))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("4 items", res.stdout)

    def test_gzip_body_under_a_deflate_label(self):
        self.route(XML_ROUTE, (gzip_wrap(danmaku_xml(6)), "deflate"))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("6 items", res.stdout)

    def test_plain_uncompressed_body_still_works(self):
        self.route(XML_ROUTE, danmaku_xml(2))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("2 items", res.stdout)

    def test_cap_warning_at_1200_items(self):
        self.route(XML_ROUTE, danmaku_xml(bili.DANMAKU_FEED_CAP))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD", "--top", "1"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("feed cap", res.stdout)
        self.assertIn("1200", res.stdout)
        self.assertIn("sample", res.stdout)
        self.assertIn("capped", res.stderr)

    def test_no_cap_warning_below_the_cap(self):
        self.route(XML_ROUTE, danmaku_xml(300))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertNotIn("feed cap", res.stdout)

    def test_rows_that_were_not_printed_are_announced(self):
        self.route(XML_ROUTE, danmaku_xml(40))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD", "--top", "5"])
        self.assertIn("35 more danmaku not shown", res.stdout)

    def test_a_malformed_timestamp_does_not_abort_the_run(self):
        self.route(XML_ROUTE, danmaku_xml(5, malformed=1))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("6 items", res.stdout)
        self.assertIn("unparsable timestamp", res.stdout)

    def test_an_html_interstitial_instead_of_xml_is_locatable(self):
        self.route(XML_ROUTE, b"<!DOCTYPE html><html><head><meta charset=utf-8></head>"
                              b"<body>blocked</body></html>")
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("comment.bilibili.com/67890.xml", res.stderr)
        self.assertIn("HTML page instead of danmaku XML", res.stderr)

    def test_truncated_xml_is_reported_as_unparseable(self):
        self.route(XML_ROUTE, b'<?xml version="1.0"?><i><d p="1.0,1,25,16')
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("not parseable XML", res.stderr)

    def test_an_empty_feed_says_so_instead_of_printing_an_empty_histogram(self):
        self.route(XML_ROUTE, danmaku_xml(0))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("no danmaku in the feed", res.stdout)
        self.assertNotIn("## Distribution", res.stdout)

    def test_legacy_markdown_plus_json_shape_still_emits_parseable_json(self):
        self.route(XML_ROUTE, danmaku_xml(3))
        res = self.go(["danmaku", "--bvid", "BV1xx411c7mD", "--format", "json"])
        line = next((entry for entry in res.stdout.splitlines() if entry.startswith("[")), None)
        self.assertIsNotNone(line, "expected a JSON array line in the markdown+json shape")
        rows = json.loads(line)
        self.assertEqual(len(rows), 3)
        self.assertIn("time", rows[0])
        self.assertIn("text", rows[0])


class TestCommentPagination(Harness):
    """The stop conditions of the signed feed walk, and how failures are classified."""

    def walk(self, pages_available, is_end_at=None, offset=True, rows_per_page=20, replies=0):
        state = {"n": 0}

        def handler(_record):
            state["n"] += 1
            page = state["n"]
            if page > pages_available:
                return reply_feed([], is_end=True)
            rows = [comment_row((page - 1) * rows_per_page + index, likes=index, replies=replies)
                    for index in range(rows_per_page)]
            ends = page >= (is_end_at if is_end_at is not None else pages_available + 1)
            next_offset = None if (ends or not offset) else f"offset-{page}"
            return reply_feed(rows, is_end=ends, next_offset=next_offset)

        self.route(WBI_FEED, handler)
        return state

    def test_is_end_stops_the_walk(self):
        self.walk(5, is_end_at=2)
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "5", "--threads", "0"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.hits(WBI_FEED), 2)
        self.assertIn("# Comments fetched: 40 in 2 page(s)", res.stdout)
        self.assertIn("is_end=true", res.stdout)

    def test_a_missing_next_offset_stops_and_warns_that_pages_may_remain(self):
        self.walk(5, offset=False)
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "5", "--threads", "0"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.hits(WBI_FEED), 1)
        self.assertIn("stopped early", res.stderr)
        self.assertIn("is_end=false", res.stdout)

    def test_an_empty_batch_stops_the_walk(self):
        self.walk(1)
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "4", "--threads", "0"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.hits(WBI_FEED), 2)
        self.assertIn("# Comments fetched: 20 in 2 page(s)", res.stdout)

    def test_the_pages_cap_is_respected(self):
        self.walk(99)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "3", "--threads", "0"])
        self.assertEqual(self.hits(WBI_FEED), 3)

    def test_default_pages_is_three(self):
        self.walk(99)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--threads", "0"])
        self.assertEqual(self.hits(WBI_FEED), 3)

    def test_a_signature_refusal_falls_back_to_the_sibling_feed(self):
        self.route(WBI_FEED, {"code": -403, "message": "sign check fail", "data": None})
        self.route(PLAIN_FEED, reply_feed([comment_row(1), comment_row(2)], is_end=True))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--threads", "0"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.hits(PLAIN_FEED), 1)
        self.assertIn("x/v2/reply/main", res.stdout)
        self.assertIn("-403", res.stdout)

    def test_a_risk_control_code_stops_the_walk_immediately(self):
        self.route(WBI_FEED, {"code": -412, "message": "risk control", "data": None})
        self.route(PLAIN_FEED, reply_feed([comment_row(1)], is_end=True))
        self.route(FLAT_FEED, flat_feed([comment_row(2)]))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertEqual(self.hits(PLAIN_FEED), 0)
        self.assertEqual(self.hits(FLAT_FEED), 0)
        self.assertIn("cooled down", res.stderr)

    def test_every_endpoint_refusing_exits_nonzero(self):
        self.route(WBI_FEED, {"code": -400, "message": "bad request", "data": None})
        self.route(PLAIN_FEED, {"code": -400, "message": "bad request", "data": None})
        self.route(FLAT_FEED, {"code": -400, "message": "bad request", "data": None})
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("# Comments fetched: 0", res.stdout)
        self.assertIn("no working endpoint", res.stdout)
        self.assertIn("no comments could be fetched", res.stderr)

    def test_a_video_genuinely_having_no_comments_is_not_a_failure(self):
        self.route(WBI_FEED, reply_feed([], is_end=True))
        self.route(PLAIN_FEED, reply_feed([], is_end=True))
        self.route(FLAT_FEED, flat_feed([]))
        res = self.go(["comments", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("# Comments fetched: 0", res.stdout)
        # An empty answer from one feed still walks the others: the endpoint that answers moves with the
        # IP, so "no rows here" is not yet "no comments".
        self.assertEqual(self.hits(WBI_FEED) + self.hits(PLAIN_FEED) + self.hits(FLAT_FEED), 3)

    def test_reply_floors_stop_on_risk_control(self):
        self.walk(1, is_end_at=1, rows_per_page=3, replies=5)
        state = {"n": 0}

        def floor(_record):
            state["n"] += 1
            if state["n"] == 1:
                return {"code": -412, "message": "risk control", "data": None}
            return {"code": 0, "data": {"page": {"count": 5},
                                        "replies": [comment_row(50, message="nested")]}}

        self.route(FLOOR_FEED, floor)
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--threads", "2", "--pages", "1"])
        self.assertEqual(self.hits(FLOOR_FEED), 1)
        self.assertIn("stopping the reply-floor walk", res.stderr)

    def test_reply_floors_are_walked_when_the_endpoint_answers(self):
        self.walk(1, is_end_at=1, rows_per_page=3, replies=5)
        self.route(FLOOR_FEED, {"code": 0, "data": {"page": {"count": 2331},
                                                    "replies": [comment_row(50, message="nested")]}})
        res = self.go(["comments", "--bvid", "BV1xx411c7mD", "--threads", "2", "--pages", "1"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.hits(FLOOR_FEED), 2)
        self.assertIn("2331 replies reported", res.stdout)
        self.assertIn("nested", res.stdout)

    def test_pagination_str_carries_the_previous_offset(self):
        self.walk(2)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "2", "--threads", "0"], sleep=0.2)
        self.assertEqual(json.loads(self.params_of(WBI_FEED, 1)["pagination_str"]),
                         {"offset": "offset-1"})
        self.assertEqual(self.params_of(WBI_FEED, 1)["mode"], "3")

    def test_the_new_flag_switches_the_ordering(self):
        self.walk(1, is_end_at=1)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--new", "--pages", "1", "--threads", "0"])
        self.assertEqual(self.params_of(WBI_FEED)["mode"], "2")

    def test_feed_requests_carry_a_valid_wbi_signature(self):
        self.walk(1, is_end_at=1)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "1", "--threads", "0"])
        params = self.params_of(WBI_FEED)
        unsigned = {key: value for key, value in params.items() if key not in ("w_rid", "wts")}
        self.assertEqual(params["w_rid"], reference_wbi_signature(
            unsigned, mixin_from_keys(IMG_KEY, SUB_KEY), params["wts"]))


class TestSleepPlumbing(Harness):
    def test_the_cli_sleep_value_reaches_every_wait(self):
        self.route(WBI_FEED, reply_feed([comment_row(1)], is_end=True))
        res = self.go_cli(["comments", "--bvid", "BV1xx411c7mD", "--threads", "0"], sleep_arg=0.37)
        self.assertEqual(res.code, EXIT_OK)
        self.assertTrue(self.sleeper.values, "no waits were recorded")
        self.assertEqual(set(self.sleeper.values), {0.37})
        self.assertEqual(len(self.sleeper.values), len(self.net.calls))

    def test_the_default_sleep_is_1_5_seconds(self):
        self.assertEqual(bili.DEFAULT_SLEEP, 1.5)
        self.route(WBI_FEED, reply_feed([comment_row(1)], is_end=True))
        self.go_cli(["comments", "--bvid", "BV1xx411c7mD", "--threads", "0"])
        self.assertEqual(set(self.sleeper.values), {1.5})

    def test_a_tiny_sleep_is_floored_and_warned(self):
        self.route(WBI_FEED, reply_feed([comment_row(1)], is_end=True))
        res = self.go_cli(["comments", "--bvid", "BV1xx411c7mD", "--threads", "0"], sleep_arg=0)
        self.assertEqual(set(self.sleeper.values), {bili.MIN_SLEEP})
        self.assertIn("below the", res.stderr)
        self.assertIn("cooled down", res.stderr)

    def test_a_second_feed_page_waits_before_it_is_requested(self):
        state = {"n": 0}

        def handler(_record):
            state["n"] += 1
            page = state["n"]
            if page > 2:
                return reply_feed([], is_end=True)
            return reply_feed([comment_row(page)], is_end=page == 2,
                              next_offset=f"offset-{page}" if page < 2 else None)

        self.route(WBI_FEED, handler)
        self.go(["comments", "--bvid", "BV1xx411c7mD", "--pages", "3", "--threads", "0"])
        self.assertEqual(self.hits(WBI_FEED), 2)
        self.assertEqual(len(self.sleeper.values), len(self.net.calls))


class TestUserVideos(Harness):
    """The high risk-control uploader endpoint: bounded requests, honest classification."""

    def test_minus_412_is_classified_as_risk_control_and_not_retried(self):
        self.route(SPACE_ARC, {"code": -412, "message": "risk control", "data": None})
        res = self.go(["user-videos", "--mid", "42"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertEqual(self.hits(SPACE_ARC), 1)
        self.assertIn("FAILED: risk control", res.stdout)
        self.assertIn("did not retry automatically", res.stdout)
        self.assertIn("dm_img", res.stdout)
        self.assertIn("not a reliable capability", res.stdout)
        self.assertIn("cooldown", res.stdout)
        self.assertIn("user-videos failed", res.stderr)

    def test_a_voucher_on_the_uploader_endpoint_is_risk_control(self):
        self.route(SPACE_ARC, {"code": 0, "message": "0", "data": {"v_voucher": "voucher_x"}})
        res = self.go(["user-videos", "--mid", "42", "--format", "json"])
        self.assertEqual(res.code, EXIT_RISK)
        document = res.json()
        self.assertEqual(document["classification"], "risk-control")
        self.assertFalse(document["ok"])
        self.assertEqual(document["requests_to_endpoint"], 1)
        self.assertEqual(self.hits(SPACE_ARC), 1)

    def test_retries_default_to_zero_for_a_transport_failure(self):
        self.route(SPACE_ARC, url_error("dns gone"))
        res = self.go(["user-videos", "--mid", "42"])
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertEqual(self.hits(SPACE_ARC), 1)
        self.assertIn("FAILED: the request never got a usable answer", res.stdout)

    def test_explicit_retries_apply_to_transport_failures_only(self):
        self.route(SPACE_ARC, lambda record: url_error("dns gone"))
        res = self.go(["user-videos", "--mid", "42", "--retries", "2"])
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertEqual(self.hits(SPACE_ARC), 3)
        self.assertIn("requests to x/space/wbi/arc/search: 3", res.stdout)
        self.assertIn("retry 1/2", res.stderr)

    def test_a_risk_code_is_never_retried_even_when_retries_is_set(self):
        self.route(SPACE_ARC, {"code": -352, "message": "risk control", "data": None})
        res = self.go(["user-videos", "--mid", "42", "--retries", "3"])
        self.assertEqual(res.code, EXIT_RISK)
        self.assertEqual(self.hits(SPACE_ARC), 1)

    def test_bad_parameters_are_classified_apart_from_a_block(self):
        self.route(SPACE_ARC, {"code": -400, "message": "bad request", "data": None})
        res = self.go(["user-videos", "--mid", "42"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("rejected the parameters", res.stdout)
        self.assertNotIn("risk control", res.stdout)

    def test_an_empty_list_is_reported_as_empty_not_as_a_failure(self):
        self.route(SPACE_ARC, space_page([], 0))
        res = self.go(["user-videos", "--mid", "42", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        document = res.json()
        self.assertEqual(document["classification"], "empty")
        self.assertEqual(document["count"], 0)
        self.assertTrue(document["ok"])

    def test_an_empty_list_with_a_nonzero_count_is_flagged_as_an_anomaly(self):
        self.route(SPACE_ARC, space_page([], 120))
        res = self.go(["user-videos", "--mid", "42"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("ANOMALY", res.stdout)
        self.assertIn("not trustworthy", res.stdout)

    def test_success_lists_videos_and_writes_stable_json(self):
        self.route(SPACE_ARC, space_page([space_video(1), space_video(2)], 2))
        res = self.go(["user-videos", "--mid", "42", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        document = res.json()
        self.assertEqual(document["classification"], "ok")
        self.assertEqual(document["endpoint"], "x/space/wbi/arc/search")
        self.assertEqual(document["count"], 2)
        first = document["videos"][0]
        self.assertEqual(first["bvid"], "BV1index1")
        self.assertEqual(first["published_utc"], iso_utc(first["published_epoch"]))

    def test_markdown_output_is_bounded_by_top(self):
        self.route(SPACE_ARC, space_page([space_video(index) for index in range(1, 6)], 5))
        res = self.go(["user-videos", "--mid", "42", "--top", "2"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("3 more in this page", res.stdout)

    def test_pages_walk_one_request_each_and_increment_pn(self):
        def handler(record):
            page = int(record["params"]["pn"])
            rows = [] if page > 2 else [space_video(page)]
            return space_page(rows, 2, pn=page)

        self.route(SPACE_ARC, handler)
        res = self.go(["user-videos", "--mid", "42", "--pages", "3"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual([call["params"]["pn"] for call in self.net.calls_for(SPACE_ARC)],
                         ["1", "2", "3"])

    def test_pages_are_capped_and_page_size_is_clamped(self):
        self.route(SPACE_ARC, space_page([space_video(1)], 999))
        self.go(["user-videos", "--mid", "42", "--pages", "99", "--ps", "500"])
        self.assertEqual(self.hits(SPACE_ARC), 10)
        self.assertEqual(self.params_of(SPACE_ARC)["ps"], "50")

    def test_mid_can_be_resolved_from_a_video(self):
        self.route(VIEW, view(mid=777))
        self.route(SPACE_ARC, space_page([space_video(1)], 1))
        res = self.go(["user-videos", "--bvid", "BV1xx411c7mD", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(res.json()["mid"], 777)
        self.assertEqual(self.params_of(SPACE_ARC)["mid"], "777")

    def test_parameters_are_signed_and_carry_no_forged_fingerprint_values(self):
        self.route(SPACE_ARC, space_page([space_video(1)], 1))
        self.go(["user-videos", "--mid", "42"])
        params = self.params_of(SPACE_ARC)
        self.assertIn("w_rid", params)
        self.assertIn("wts", params)
        for forged in ("dm_img_list", "dm_img_str", "dm_cover_img_str", "buvid3"):
            self.assertNotIn(forged, params)

    def test_a_missing_target_is_a_usage_error(self):
        res = run(bili, ["user-videos"])
        self.assertEqual(res.code, EXIT_CONFIG)


class TestSearch(Harness):
    @staticmethod
    def payload(count=2):
        rows = [{"bvid": f"BV1search{index}", "aid": 500 + index,
                 "title": f"<em>教程</em> video {index}", "author": f"<em>up{index}</em>",
                 "play": 10 * index, "video_review": index, "duration": "1:23",
                 "pubdate": 1700000000 + index} for index in range(1, count + 1)]
        return {"code": 0, "message": "0", "data": {"result": rows, "numResults": count * 3}}

    def test_json_output_is_exactly_one_document_on_stdout(self):
        self.route(SEARCH_SIGNED, self.payload())
        res = self.go(["search", "--keyword", "教程", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        document = res.json()
        self.assertEqual(document["command"], "search")
        self.assertTrue(document["ok"])
        self.assertEqual(document["count"], 2)
        self.assertEqual(document["estimated_total"], 6)
        self.assertEqual(document["endpoint"], "x/web-interface/wbi/search/type")
        first = document["results"][0]
        self.assertEqual(first["title"], "教程 video 1")
        self.assertEqual(first["bvid"], "BV1search1")
        self.assertEqual(first["danmaku"], 1)

    def test_an_empty_result_carries_a_warning_in_json(self):
        self.route(SEARCH_SIGNED, {"code": 0, "message": "0", "data": {"result": [], "numResults": 0}})
        res = self.go(["search", "--keyword", "nothing", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        document = res.json()
        self.assertEqual(document["count"], 0)
        self.assertTrue(any("risk control" in warning for warning in document["warnings"]))

    def test_the_markdown_shape_is_kept(self):
        self.route(SEARCH_SIGNED, self.payload())
        res = self.go(["search", "--keyword", "教程", "--top", "1"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("# Search", res.stdout)
        self.assertIn("more on this page", res.stdout)

    def test_the_unsigned_fallback_is_used_for_a_non_risk_failure(self):
        self.route(SEARCH_SIGNED, {"code": -400, "message": "bad params", "data": None})
        self.route(SEARCH_PLAIN, self.payload(1))
        res = self.go(["search", "--keyword", "x", "--format", "json"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(res.json()["endpoint"], "x/web-interface/search/type")
        self.assertEqual(self.hits(SEARCH_SIGNED), 1)
        self.assertEqual(self.hits(SEARCH_PLAIN), 1)

    def test_both_endpoints_refusing_exits_nonzero(self):
        self.route(SEARCH_SIGNED, {"code": -400, "message": "bad params", "data": None})
        self.route(SEARCH_PLAIN, {"code": -400, "message": "bad params", "data": None})
        res = self.go(["search", "--keyword", "x", "--format", "json"])
        self.assertEqual(res.code, EXIT_API)
        self.assertFalse(res.json()["ok"])
        self.assertEqual(len(res.json()["warnings"]), 2)

    def test_keyword_page_and_search_type_reach_the_query(self):
        self.route(SEARCH_SIGNED, self.payload(1))
        self.go(["search", "--keyword", "abc", "--page", "4"])
        params = self.params_of(SEARCH_SIGNED)
        self.assertEqual(params["keyword"], "abc")
        self.assertEqual(params["page"], "4")
        self.assertEqual(params["search_type"], "video")


class TestErrorShapes(Harness):
    def test_an_endpoint_code_names_the_endpoint_and_the_code(self):
        self.route(VIEW, {"code": 62002, "message": "not found", "data": None})
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("x/web-interface/view", res.stderr)
        self.assertIn("62002", res.stderr)
        self.assertIn("video does not exist", res.stderr)

    def test_code_zero_without_data_is_locatable(self):
        self.route(VIEW, {"code": 0, "message": "0", "data": None})
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("code 0 with no data", res.stderr)
        self.assertIn("BV1xx411c7mD", res.stderr)

    def test_an_http_status_is_a_transport_failure(self):
        self.route(VIEW, http_error("https://api.bilibili.com/x/web-interface/view", 412))
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertIn("HTTP 412", res.stderr)

    def test_a_network_failure_is_a_transport_failure(self):
        self.route(VIEW, url_error("timed out"))
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertIn("timed out", res.stderr)

    def test_a_non_json_body_is_reported_as_malformed(self):
        self.route(VIEW, b"<html>rate limited</html>")
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("not JSON", res.stderr)
        self.assertIn("x/web-interface/view", res.stderr)

    def test_json_that_is_not_an_object_is_reported(self):
        self.route(VIEW, b"[1, 2, 3]")
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("not a JSON object", res.stderr)

    def test_an_oversized_response_is_refused(self):
        self.route(VIEW, b"x" * (bili.MAX_RESPONSE_BYTES + 4096))
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertIn("byte cap", res.stderr)

    def test_an_unexpected_internal_error_gets_its_own_code(self):
        original = bili.cmd_view
        previous = os.environ.pop("BILI_DEBUG", None)
        try:
            def boom(client, args):
                raise ValueError("a bug in the client")
            bili.cmd_view = boom
            res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        finally:
            bili.cmd_view = original
            if previous is not None:
                os.environ["BILI_DEBUG"] = previous
        self.assertEqual(res.code, EXIT_UNEXPECTED)
        self.assertIn("unexpected ValueError", res.stderr)
        self.assertIn("BILI_DEBUG", res.stderr)
        self.assertNotIn("Traceback", res.stderr)

    def test_the_traceback_is_available_through_the_environment(self):
        original = bili.cmd_view
        previous = os.environ.get("BILI_DEBUG")
        try:
            os.environ["BILI_DEBUG"] = "1"

            def boom(client, args):
                raise ValueError("debug me")
            bili.cmd_view = boom
            res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        finally:
            bili.cmd_view = original
            if previous is None:
                os.environ.pop("BILI_DEBUG", None)
            else:
                os.environ["BILI_DEBUG"] = previous
        self.assertEqual(res.code, EXIT_UNEXPECTED)
        self.assertIn("Traceback", res.stderr)

    def test_a_query_string_never_leaks_into_an_error_message(self):
        self.route(VIEW, http_error("https://api.bilibili.com/x/web-interface/view", 412))
        res = self.go(["view", "--bvid", "BV1xx411c7mD"])
        self.assertNotIn("bvid=", res.combined)


class TestSubtitles(Harness):
    transcript = {"body": [{"from": 1.2, "to": 3.4, "content": "第一句话"},
                           {"from": 61.0, "to": 62.0, "content": "second line"}]}

    @staticmethod
    def player(url="https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/x?auth_key=1700-SECRET"):
        return {"code": 0, "message": "0", "data": {"subtitle": {"subtitles": [
            {"lan": "zh-CN", "lan_doc": "中文", "ai_type": 0, "subtitle_url": url}]}}}

    def test_without_a_cookie_it_exits_4_and_explains(self):
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"])
        self.assertEqual(res.code, EXIT_UNAVAILABLE)
        self.assertIn("need a logged-in cookie", res.stdout.lower())

    def test_the_transcript_is_printed_with_a_cookie(self):
        self.route("/x/player/wbi/v2", self.player())
        self.route(SUBTITLE_ROUTE, self.transcript)
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"], cookie={"SESSDATA": "SECRETSESSDATA123"})
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("[00:01] 第一句话", res.stdout)
        self.assertIn("[01:01] second line", res.stdout)

    def test_an_empty_player_subtitle_list_is_not_reported_as_success(self):
        self.route("/x/player/wbi/v2", {"code": 0, "data": {"subtitle": {"subtitles": []}}})
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"], cookie={"SESSDATA": "s"})
        self.assertEqual(res.code, EXIT_UNAVAILABLE)
        self.assertIn("No subtitles", res.stdout)

    def test_a_signed_auth_key_url_is_never_echoed(self):
        self.route("/x/player/wbi/v2", self.player())
        self.route(SUBTITLE_ROUTE, url_error("expired"))
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"], cookie={"SESSDATA": "SECRETSESSDATA123"})
        self.assertEqual(res.code, EXIT_TRANSPORT)
        self.assertNotIn("auth_key", res.combined)
        self.assertNotIn("SECRET", res.combined)

    def test_an_unparsable_subtitle_body_is_locatable(self):
        self.route("/x/player/wbi/v2", self.player())
        self.route(SUBTITLE_ROUTE, b"<html>gone</html>")
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"], cookie={"SESSDATA": "s"})
        self.assertEqual(res.code, EXIT_API)
        self.assertIn("subtitle body is not JSON", res.stderr)

    def test_max_lines_bounds_the_transcript(self):
        self.route("/x/player/wbi/v2", self.player())
        self.route(SUBTITLE_ROUTE,
                   {"body": [{"from": index, "content": f"line {index}"} for index in range(10)]})
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD", "--max-lines", "3"],
                      cookie={"SESSDATA": "s"})
        self.assertIn("7 lines not shown", res.stdout)

    def test_a_transcript_body_with_no_lines_is_reported(self):
        self.route("/x/player/wbi/v2", self.player())
        self.route(SUBTITLE_ROUTE, {"body": []})
        res = self.go(["subtitles", "--bvid", "BV1xx411c7mD"], cookie={"SESSDATA": "s"})
        self.assertEqual(res.code, EXIT_UNAVAILABLE)
        self.assertIn("transcript body is empty", res.stdout)


class TestCookieSafety(Harness):
    secret_sessdata = "SECRETSESSDATAvalue1234567890"
    secret_jct = "SECRETJCTvalue0987654321"

    def test_the_cookie_is_sent_but_never_printed_on_a_refusal(self):
        self.route(VIEW, {"code": -412, "message": "blocked", "data": None})
        path = self.cookie_file(f"SESSDATA={self.secret_sessdata}; bili_jct={self.secret_jct}")
        res = self.go_cli(["view", "--bvid", "BV1xx411c7mD"], cookie_file=path)
        self.assertEqual(res.code, EXIT_RISK)
        self.assertNotIn(self.secret_sessdata, res.combined)
        self.assertNotIn(self.secret_jct, res.combined)
        self.assertIn(f"SESSDATA={self.secret_sessdata}", self.net.calls[0]["headers"]["cookie"])

    def test_cookie_names_are_logged_without_values(self):
        path = self.cookie_file(f"SESSDATA={self.secret_sessdata}; bili_jct={self.secret_jct}")
        res = self.go_cli(["view", "--bvid", "BV1xx411c7mD"], cookie_file=path)
        self.assertIn("names: SESSDATA, bili_jct", res.stderr)
        self.assertNotIn(self.secret_sessdata, res.stderr)

    def test_a_bom_before_the_first_cookie_name_is_tolerated(self):
        with contextlib.redirect_stderr(io.StringIO()):
            loaded = bili.load_cookie(self.cookie_file("\ufeffSESSDATA=" + self.secret_sessdata))
        self.assertEqual(list(loaded), ["SESSDATA"])

    def test_a_missing_cookie_file_is_a_config_error_exit_2(self):
        missing = str(Path(tempfile.gettempdir()) / "bili-cookie-does-not-exist.txt")
        res = run(bili, ["--cookie-file", missing, "view", "--bvid", "BV1"])
        self.assertEqual(res.code, EXIT_CONFIG)
        self.assertIn("cannot read cookie file", res.stderr)

    def test_an_empty_cookie_file_is_reported_not_ignored(self):
        res = self.go_cli(["view", "--bvid", "BV1xx411c7mD"], cookie_file=self.cookie_file("   "))
        self.assertEqual(res.code, EXIT_CONFIG)
        self.assertIn("holds no `name=value` pairs", res.stderr)

    def test_the_sources_never_print_a_credential_expression(self):
        """A cheap guard for the rule the functional tests cannot cover: new code must not echo cookies."""
        banned = ('f"{k}={v}"', "cookie_header(", "SESSDATA=", "self.cookie", "self.headers")
        for rel in ("dsh-bilibili-toolkit/assets/bili-read/scripts/bili.py",
                    "dsh-bilibili-toolkit/assets/bili-post/scripts/bili_post.py"):
            text = (bili_fake_net.REPO_ROOT / rel).read_text(encoding="utf-8")
            for line in text.splitlines():
                if re.search(r"\b(print|log)\s*\(", line):
                    for needle in banned:
                        self.assertNotIn(needle, line, f"{rel}: {line.strip()}")


class TestCliContract(Harness):
    """The subcommand and flag names an agent already knows must keep working."""

    def test_every_documented_example_still_parses_or_runs(self):
        read_parser = bili.build_parser()
        for skill in ("bili-read", "bili-post"):
            text = (bili_fake_net.REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / skill / "SKILL.md")
            blocks = re.findall(r"```sh\n(.*?)```", text.read_text(encoding="utf-8"), flags=re.S)
            lines = [entry.strip() for block in blocks for entry in block.splitlines() if entry.strip()]
            self.assertTrue(lines, f"{skill} has no runnable example")
            for line in lines:
                argv = shlex.split(line)
                self.assertEqual(argv[0], "python", f"{skill}: example must start with python: {line}")
                self.assertIn("scripts/", argv[1], f"{skill}: example must name its script: {line}")
                if skill == "bili-read":
                    try:
                        read_parser.parse_args(argv[2:])
                    except SystemExit as signal:
                        raise AssertionError(f"{skill}: example {line!r} no longer parses "
                                             f"(exit {signal.code})")
                else:
                    routes = {"/x/web-interface/view": {"code": 0, "message": "0",
                                                        "data": {"aid": 12345}}}
                    res = run(bili_fake_net.bili_post, argv[2:],
                              http=FakeHttp(routes), sleeper=lambda seconds: None)
                    self.assertNotIn("usage:", res.stderr,
                                     f"{skill}: example {line!r} is no longer a valid command line")
                    self.assertNotEqual(res.code, EXIT_UNEXPECTED,
                                        f"{skill}: example {line!r} crashed: {res.stderr}")

    def test_poster_examples_name_a_cookie_file_only_for_a_real_send(self):
        """The dry-run default is a safety property: a documented send must show where the cookie is."""
        text = (bili_fake_net.REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / "bili-post" / "SKILL.md")
        blocks = re.findall(r"```sh\n(.*?)```", text.read_text(encoding="utf-8"), flags=re.S)
        lines = [entry.strip() for block in blocks for entry in block.splitlines() if entry.strip()]
        self.assertTrue(lines)
        for line in lines:
            if "--yes" in line:
                self.assertIn("--cookie-file", line, f"a documented send must name its cookie file: {line}")


    def test_existing_subcommands_and_flags_are_unchanged(self):
        parser = bili.build_parser()
        cases = (["view", "--bvid", "BV1", "--description"],
                 ["view", "--aid", "1"],
                 ["danmaku", "--bvid", "BV1", "--cid", "12"],
                 ["comments", "--bvid", "BV1", "--pages", "2", "--size", "5", "--new", "--threads", "0"],
                 ["subtitles", "--bvid", "BV1", "--cid", "12", "--lang", "en", "--max-lines", "5"],
                 ["search", "--keyword", "k", "--page", "2"],
                 ["user-videos", "--mid", "7", "--pn", "2", "--pages", "2", "--ps", "30",
                  "--order", "click", "--retries", "1"])
        for argv in cases:
            self.assertEqual(parser.parse_args(argv).command, argv[0])
        # The shared options keep working on either side of the subcommand.
        for argv in (["--top", "5", "view", "--bvid", "BV1"],
                     ["view", "--bvid", "BV1", "--top", "5"],
                     ["--format", "json", "search", "--keyword", "k"],
                     ["search", "--keyword", "k", "--max-chars", "40"],
                     ["--sleep", "2", "view", "--bvid", "BV1"],
                     ["view", "--bvid", "BV1", "--cookie-file", "x.txt"]):
            parsed = parser.parse_args(argv)
            self.assertEqual(parsed.command, "view" if "view" in argv else "search")

    def test_no_exit_constant_is_dead_code(self):
        """A declared status nobody returns is documentation that lies about the CLI."""
        text = (bili_fake_net.READ_SCRIPT).read_text(encoding="utf-8")
        for name in [entry for entry in dir(bili) if entry.startswith("EXIT_") and entry != "EXIT_OK"]:
            self.assertGreater(len(re.findall(rf"\b{name}\b", text)), 1,
                               f"{name} is declared in bili.py but never used")

    def test_usage_and_configuration_errors_exit_2_without_any_request(self):
        for argv in (["view"], ["danmaku"], ["subtitles"], ["search"], ["user-videos"],
                     ["view", "--definitely-not-a-flag"], ["nonsense"]):
            res = run(bili, argv)
            self.assertEqual(res.code, EXIT_CONFIG, f"{argv} should be a usage error, got {res.code}")

    def test_exit_code_constants_match_the_documented_table(self):
        """The module docstring, the SKILL.md table, and the returned codes must not drift apart."""
        self.assertEqual((bili.EXIT_CONFIG, bili.EXIT_API, bili.EXIT_UNAVAILABLE),
                         (EXIT_CONFIG, EXIT_API, EXIT_UNAVAILABLE))
        self.assertEqual((bili.EXIT_RISK, bili.EXIT_TRANSPORT, bili.EXIT_UNEXPECTED),
                         (EXIT_RISK, EXIT_TRANSPORT, EXIT_UNEXPECTED))
        docstring = bili.__doc__ or ""
        table = (bili_fake_net.REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / "bili-read" / "SKILL.md")
        table = table.read_text(encoding="utf-8")
        for code in (0, EXIT_CONFIG, EXIT_API, EXIT_UNAVAILABLE, EXIT_RISK, EXIT_TRANSPORT,
                     EXIT_UNEXPECTED, 130):
            self.assertRegex(docstring, rf"(?m)^\s*{code}\s", f"exit {code} is missing from the docstring")
            self.assertRegex(table, rf"(?m)^\|\s*{code}\s*\|", f"exit {code} is missing from SKILL.md")
        self.assertNotIn("| 1 |", table, "this script never returns 1: argparse uses 2")


class TestShippedFilesArePortable(unittest.TestCase):
    """This repository is published: no machine paths, no account names, no leftover placeholders."""

    SHIPPED = ("dsh-bilibili-toolkit/assets/bili-read/scripts/bili.py",
               "dsh-bilibili-toolkit/assets/bili-post/scripts/bili_post.py",
               "dsh-bilibili-toolkit/assets/bili-read/SKILL.md",
               "dsh-bilibili-toolkit/assets/bili-post/SKILL.md",
               "dsh-bilibili-toolkit/README.md",
               "dsh-bilibili-toolkit/index.js")

    def test_no_absolute_machine_paths(self):
        for rel in self.SHIPPED:
            text = (bili_fake_net.REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertIsNone(re.search(r"(?<![A-Za-z0-9])[A-Za-z]:[\\/]", text),
                              f"{rel} contains a drive-qualified path")
            self.assertIsNone(re.search(r"/(?:home|Users)/[A-Za-z0-9_.-]+", text),
                              f"{rel} contains a home-directory path")

    def test_no_local_account_name(self):
        username = os.environ.get("USERNAME") or os.environ.get("USER") or ""
        if not username:
            self.skipTest("no account name in the environment to check against")
        for rel in self.SHIPPED:
            text = (bili_fake_net.REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn(username, text, f"{rel} mentions the local account name")

    def test_skill_frontmatter_matches_its_directory(self):
        for skill in ("bili-read", "bili-post"):
            path = bili_fake_net.REPO_ROOT / "dsh-bilibili-toolkit" / "assets" / skill / "SKILL.md"
            match = re.search(r"^name:\s*(\S+)\s*$", path.read_text(encoding="utf-8"), flags=re.M)
            self.assertIsNotNone(match, f"{skill}/SKILL.md has no name field")
            self.assertEqual(match.group(1), skill)

    def test_running_the_suite_leaves_no_bytecode_in_the_bundle(self):
        """The scripts are imported from inside the package directory: nothing may be written there."""
        stray = sorted(entry.name for entry in
                       (bili_fake_net.REPO_ROOT / "dsh-bilibili-toolkit").rglob("__pycache__"))
        self.assertEqual(stray, [])


if __name__ == "__main__":
    import bili_post_offline_test

    loader = unittest.defaultTestLoader
    suite = loader.loadTestsFromModule(sys.modules[__name__])
    suite.addTests(loader.loadTestsFromModule(bili_post_offline_test))
    outcome = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if outcome.wasSuccessful() else 1)
