#!/usr/bin/env python3
"""Offline test suite for the bili-post script (`assets/bili-post/scripts/bili_post.py`).

Nothing is ever sent: the transport object is replaced, so the send path, the captcha stop, the
risk-control stop, and the read-back verification are all exercised against canned payloads.

Run through the combined suite (`python tests/bili_offline_test.py`) or on its own:
    python tests/bili_post_offline_test.py
"""

from __future__ import annotations

import contextlib
import io
import os
import re
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import bili_fake_net  # noqa: E402
from bili_fake_net import bili_post, flat_feed, reply_feed, run, Sleeper  # noqa: E402

EXIT_OK, EXIT_REFUSED, EXIT_REQUEST, EXIT_NOT_SENT = 0, 2, 3, 4
EXIT_CAPTCHA, EXIT_UNVERIFIED, EXIT_RISK = 5, 6, 8

VIEW_PATH = "/x/web-interface/view"
ADD_PATH = "/x/v2/reply/add"
FLOOR_PATH = "/x/v2/reply/reply"
FLAT_PATH = "/x/v2/reply"

SECRET_SESSDATA = "SECRETSESSDATAvalue1234567890"
SECRET_JCT = "SECRETJCTvalue0987654321"


def setUpModule():
    """Nothing here may send a comment or fetch a page: the transport is always replaced."""
    bili_fake_net.block_network()
    bili_fake_net.isolate_environment()


def tearDownModule():
    bili_fake_net.restore_environment()
    bili_fake_net.restore_network()


class FakeHttp:
    """Stand-in for bili_post.Http: routes GET paths to payloads and records POST bodies."""

    def __init__(self, get_routes=None, post=None):
        self.get_routes = dict(get_routes or {})
        self.post = post
        self.get_calls = []
        self.post_calls = []

    def get_json(self, url: str) -> dict:
        parts = urllib.parse.urlsplit(url)
        record = {"url": url, "path": parts.path,
                  "params": dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))}
        self.get_calls.append(record)
        if parts.path not in self.get_routes:
            raise AssertionError(f"unexpected GET {parts.netloc}{parts.path}?{parts.query}")
        value = self.get_routes[parts.path]
        if isinstance(value, BaseException):
            raise value
        if callable(value):
            value = value(record)
        return value

    def post_form(self, url: str, fields: dict, cookie_header: str) -> dict:
        self.post_calls.append({"url": url, "fields": dict(fields), "cookie": cookie_header})
        value = self.post
        if isinstance(value, BaseException):
            raise value
        if callable(value):
            value = value(fields)
        return value

    def paths(self):
        return [call["path"] for call in self.get_calls]


class PosterCase(unittest.TestCase):
    def setUp(self):
        self.http = FakeHttp(get_routes={VIEW_PATH: {"code": 0, "message": "0",
                                                     "data": {"aid": 12345, "bvid": "BV1xx411c7mD"}}})
        self.sleeper = Sleeper()

    def cookie_file(self, text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}"):
        handle = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
        handle.write(text)
        handle.close()
        self.addCleanup(os.unlink, handle.name)
        return handle.name

    def go(self, argv, http=None, cookie_text=None, cookie_path=None):
        argv = list(argv)
        if cookie_text is not None:
            argv[0:0] = ["--cookie-file", self.cookie_file(cookie_text)]
        elif cookie_path is not None:
            argv[0:0] = ["--cookie-file", cookie_path]
        return run(bili_post, argv, http=http or self.http, sleeper=self.sleeper)


class TestDryRunIsHarmless(PosterCase):
    def test_dry_run_sends_nothing(self):
        res = self.go(["--bvid", "BV1xx411c7mD", "--message", "hello there"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.http.post_calls, [])
        self.assertIn("DRY RUN: nothing was sent", res.stdout)
        self.assertIn("- text: hello there", res.stdout)

    def test_dry_run_still_resolves_the_aid(self):
        res = self.go(["--bvid", "BV1xx411c7mD", "--message", "hello"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("target: aid 12345, top-level comment", res.stdout)

    def test_an_explicit_aid_skips_the_lookup_request(self):
        res = self.go(["--aid", "999", "--message", "hello"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertEqual(self.http.get_calls, [])
        self.assertIn("target: aid 999", res.stdout)

    def test_without_a_cookie_the_dry_run_says_what_would_be_needed(self):
        res = self.go(["--aid", "999", "--message", "hello"])
        self.assertIn("no usable cookie", res.stdout)
        self.assertIn("SESSDATA", res.stdout)
        self.assertEqual(self.http.get_calls, [])

    def test_sending_without_cookies_is_refused_before_any_request(self):
        res = self.go(["--aid", "999", "--message", "hello", "--yes"])
        self.assertEqual(res.code, EXIT_REFUSED)
        self.assertEqual(self.http.post_calls, [])
        self.assertEqual(self.http.get_calls, [])
        self.assertIn("A real send needs these cookies", res.stdout)


class TestLocalRefusals(PosterCase):
    def test_a_message_over_the_limit_is_refused(self):
        res = self.go(["--aid", "999", "--message", "x" * 1001, "--yes"])
        self.assertEqual(res.code, EXIT_REFUSED)
        self.assertIn("exceeds the 1000 character limit", res.stdout)
        self.assertEqual(self.http.post_calls, [])

    def test_an_empty_message_is_a_usage_error(self):
        res = self.go(["--aid", "999", "--message", "   "])
        self.assertEqual(res.code, 2)

    def test_no_target_id_is_a_usage_error(self):
        res = self.go(["--message", "hello"])
        self.assertEqual(res.code, 2)
        self.assertEqual(self.http.post_calls, [])

    def test_an_unreadable_cookie_file_is_reported_not_crashed(self):
        missing = str(Path(tempfile.gettempdir()) / "bili-post-cookie-missing.txt")
        res = self.go(["--aid", "999", "--message", "hello", "--yes"], cookie_path=missing)
        self.assertEqual(res.code, EXIT_REFUSED)
        self.assertIn("cannot read cookie file", res.stderr)

    def test_a_cookie_file_with_no_pairs_is_reported(self):
        res = self.go(["--aid", "999", "--message", "hello", "--yes"], cookie_text="just-some-text")
        self.assertEqual(res.code, EXIT_REFUSED)
        self.assertIn("holds no `name=value` pairs", res.stderr)

    def test_a_bom_in_the_cookie_file_does_not_hide_the_first_cookie_name(self):
        with contextlib.redirect_stderr(io.StringIO()):
            loaded = bili_post.load_cookie(self.cookie_file("\ufeffSESSDATA=" + SECRET_SESSDATA))
        self.assertEqual(list(loaded), ["SESSDATA"])


class TestSendOutcomes(PosterCase):
    def send(self, payload, argv=None):
        self.http.post = payload
        return self.go(argv or ["--aid", "12345", "--message", "hello", "--yes"],
                       cookie_text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}")

    def test_a_captcha_stops_the_run_and_points_at_a_browser(self):
        res = self.send({"code": 12015, "message": "captcha required"})
        self.assertEqual(res.code, EXIT_CAPTCHA)
        self.assertIn("Stopped:", res.stdout)
        self.assertIn("browser", res.stdout)
        self.assertEqual(self.http.paths(), [])  # no verification reads after a stopped send

    def test_risk_control_gets_its_own_exit_code(self):
        res = self.send({"code": -352, "message": "risk control"})
        self.assertEqual(res.code, EXIT_RISK)
        self.assertIn("risk control", res.stdout)
        self.assertIn("widens the block", res.stdout)

    def test_another_error_code_is_reported_as_not_sent(self):
        res = self.send({"code": -111, "message": "csrf invalid"})
        self.assertEqual(res.code, EXIT_NOT_SENT)
        self.assertIn("Not sent: code -111", res.stdout)
        self.assertIn("csrf token missing or wrong", res.stdout)

    def test_the_csrf_token_is_sent_but_never_printed(self):
        res = self.send({"code": -111, "message": "csrf invalid"})
        self.assertEqual(self.http.post_calls[0]["fields"]["csrf"], SECRET_JCT)
        self.assertNotIn(SECRET_SESSDATA, res.combined)
        self.assertNotIn(SECRET_JCT, res.combined)
        self.assertNotIn("csrf=", res.combined)
        self.assertIn(SECRET_SESSDATA, self.http.post_calls[0]["cookie"])  # sent, not printed

    def test_a_send_request_failure_exits_3(self):
        self.send(bili_post.SendError("connection reset", EXIT_REQUEST, "transport"))
        res = self.go(["--aid", "12345", "--message", "hello", "--yes"],
                      cookie_text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}")
        self.assertEqual(res.code, EXIT_REQUEST)
        self.assertIn("connection reset", res.stderr)

    def test_a_non_json_answer_is_locatable(self):
        self.send(bili_post.SendError("x/v2/reply/add answered with something that is not JSON",
                                      EXIT_REQUEST, "malformed"))
        res = self.go(["--aid", "12345", "--message", "hello", "--yes"],
                      cookie_text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}")
        self.assertEqual(res.code, EXIT_REQUEST)
        self.assertIn("not JSON", res.stderr)


class TestReadBackVerification(PosterCase):
    def accepted(self, rpid=999, replies=None):
        self.http.post = {"code": 0, "message": "0", "data": {"rpid": rpid}}
        self.http.get_routes[FLOOR_PATH] = reply_feed(replies or [], is_end=True)
        self.http.get_routes[FLAT_PATH] = flat_feed([])

    def send(self, argv):
        return self.go(argv, cookie_text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}")

    def test_a_nested_reply_is_found_under_the_root_it_replied_to(self):
        self.accepted(rpid=999, replies=[{"rpid": 999, "member": {"uname": "me"},
                                          "content": {"message": "hello"}}])
        res = self.send(["--aid", "12345", "--message", "hello", "--reply-to", "555", "--yes"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("Verified:", res.stdout)
        self.assertIn("root=555", res.stdout)

    def test_a_top_level_comment_is_checked_in_the_flat_feed_not_under_itself(self):
        self.accepted(rpid=999)
        self.http.get_routes[FLAT_PATH] = flat_feed([{"rpid": 999, "member": {"uname": "me"},
                                                      "content": {"message": "hello"}}])
        res = self.send(["--aid", "12345", "--message", "hello", "--yes"])
        self.assertEqual(res.code, EXIT_OK)
        self.assertIn("Verified:", res.stdout)
        self.assertIn("x/v2/reply pn=1", res.stdout)
        self.assertNotIn(FLOOR_PATH, self.http.paths())
        self.assertIn("not its own reply floor", res.stdout)

    def test_an_accepted_but_unreadable_send_exits_6_and_lists_the_checks(self):
        self.accepted(rpid=999)
        res = self.send(["--aid", "12345", "--message", "hello", "--yes"])
        self.assertEqual(res.code, EXIT_UNVERIFIED)
        self.assertIn("NOT verified", res.stdout)
        self.assertIn("accepted, not confirmed", res.stdout)
        self.assertIn("x/v2/reply pn=1", res.stdout)
        self.assertIn("x/v2/reply pn=2", res.stdout)
        self.assertEqual(self.sleeper.values,
                         [bili_post.PUBLISH_DELAY, bili_post.FEED_PAUSE, bili_post.FEED_PAUSE])

    def test_a_missing_rpid_is_reported_as_nothing_to_read_back(self):
        self.http.post = {"code": 0, "message": "0", "data": {}}
        res = self.send(["--aid", "12345", "--message", "hello", "--yes"])
        self.assertEqual(res.code, EXIT_UNVERIFIED)
        self.assertIn("no rpid", res.stdout)
        self.assertEqual(self.http.get_calls, [])

    def test_a_failing_verification_check_is_named_not_swallowed(self):
        self.accepted(rpid=999)
        self.http.get_routes[FLAT_PATH] = bili_post.SendError("HTTP 412 from x/v2/reply",
                                                              EXIT_REQUEST, "transport")
        res = self.send(["--aid", "12345", "--message", "hello", "--yes"])
        self.assertEqual(res.code, EXIT_UNVERIFIED)
        self.assertIn("check failed", res.stdout)


class TestIdResolution(PosterCase):
    def send_with_bvid(self):
        return self.go(["--bvid", "BV1xx411c7mD", "--message", "hello", "--yes"],
                       cookie_text=f"SESSDATA={SECRET_SESSDATA}; bili_jct={SECRET_JCT}")

    def test_a_video_that_does_not_exist_names_the_code(self):
        self.http.get_routes[VIEW_PATH] = {"code": 62002, "message": "not found", "data": None}
        res = self.send_with_bvid()
        self.assertEqual(res.code, EXIT_REQUEST)
        self.assertIn("62002", res.stderr)
        self.assertIn("x/web-interface/view", res.stderr)

    def test_a_risk_control_answer_while_resolving_exits_8(self):
        self.http.get_routes[VIEW_PATH] = {"code": -412, "message": "blocked", "data": None}
        res = self.send_with_bvid()
        self.assertEqual(res.code, EXIT_RISK)
        self.assertEqual(self.http.post_calls, [])

    def test_code_zero_without_an_aid_is_a_locatable_failure(self):
        self.http.get_routes[VIEW_PATH] = {"code": 0, "message": "0", "data": {}}
        res = self.send_with_bvid()
        self.assertEqual(res.code, EXIT_REQUEST)
        self.assertIn("no aid for BV1xx411c7mD", res.stderr)

    def test_a_network_failure_while_resolving_exits_3(self):
        self.http.get_routes[VIEW_PATH] = bili_post.SendError("network failure", EXIT_REQUEST, "transport")
        res = self.send_with_bvid()
        self.assertEqual(res.code, EXIT_REQUEST)
        self.assertEqual(self.http.post_calls, [])


class TestHttpGuards(PosterCase):
    def test_a_non_json_body_raises_instead_of_returning_garbage(self):
        with self.assertRaises(bili_post.SendError) as caught:
            bili_post.Http._json(b"<html>captcha</html>", ADD_PATH)
        self.assertEqual(caught.exception.exit_code, EXIT_REQUEST)
        self.assertIn("not JSON", str(caught.exception))
        self.assertIn(ADD_PATH, str(caught.exception))

    def test_a_json_array_is_rejected_as_malformed(self):
        with self.assertRaises(bili_post.SendError) as caught:
            bili_post.Http._json(b"[1,2]", ADD_PATH)
        self.assertIn("not a JSON object", str(caught.exception))

    def test_no_exit_constant_is_dead_code(self):
        text = bili_fake_net.POST_SCRIPT.read_text(encoding="utf-8")
        for name in [entry for entry in dir(bili_post) if entry.startswith("EXIT_") and entry != "EXIT_OK"]:
            self.assertGreater(len(re.findall(rf"\b{name}\b", text)), 1,
                               f"{name} is declared in bili_post.py but never used")

    def test_descriptions_of_exit_codes_stay_documented(self):
        """The SKILL.md table and the module docstring must not drift apart silently."""
        doc = bili_post.__doc__ or ""
        for code in (EXIT_REFUSED, EXIT_REQUEST, EXIT_NOT_SENT, EXIT_CAPTCHA, EXIT_UNVERIFIED, EXIT_RISK):
            self.assertIn(f"{code} ", doc, f"exit code {code} is not documented in the module docstring")


if __name__ == "__main__":
    loader = unittest.defaultTestLoader
    suite = loader.loadTestsFromModule(sys.modules[__name__])
    outcome = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(0 if outcome.wasSuccessful() else 1)
