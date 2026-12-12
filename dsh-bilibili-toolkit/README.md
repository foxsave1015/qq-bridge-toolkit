# Bilibili toolkit (read-only)

Two skills. `bili-read` is a standard-library Python client for Bilibili's public web endpoints, and
`bili-post` writes one comment — only when you say so explicitly. The plugin registers a skill
provider; it adds no tools and never runs by itself.

## What it can actually get

| Command | Anonymous | Notes |
|---|---|---|
| `view` | yes | Title, UP, parts, cids, stats, subtitle **language list** (URLs are empty). |
| `danmaku` | yes | ~1200 most recent items, time distribution, repeated lines, bigram keywords. |
| `comments` | yes, once signed | 20 per page with a WBI signature, plus reply floors (one floor measured 2331 replies). Unsigned yields only about the top 3 hot comments. |
| `search` | yes | WBI-signed with an unsigned retry; empty can mean risk control. `--format json` writes one JSON document to stdout. |
| `subtitles` | **no** | Needs a cookie file with SESSDATA; without one the script exits 4 and says why. |
| `user-videos` | **not reliably** | Known high risk-control endpoint (`x/space/wbi/arc/search`): observed returning `-412`/`-352` even signed, and the browser's device-fingerprint parameters are not sent or forged. One request by default, never auto-retried, and the output says which kind of failure happened. Availability is unverified. |

Those caps were measured against the live endpoints, not copied from documentation. The skill states
them so an agent never reports "the video has 3 comments".

Failures never collapse into an empty success: each run exits with a code that names the failure class
(2 local configuration, 3 endpoint code or unreadable body, 4 capability unavailable, 5 risk control
including `code 0` with a `v_voucher`, 6 transport, 7 unexpected), and the message includes the endpoint
path and the code. Query strings are not echoed, so a signed `auth_key` subtitle link and the cookie
header never reach the output. The offline suite in `tests/` covers those paths without a network.

## `bili-post` — writes as your account

| Behaviour | Status |
|---|---|
| Dry run unless `--yes` | verified: nothing is sent |
| `--yes` without SESSDATA + bili_jct | verified: refuses, exit 2, no request sent |
| Text over 1000 characters | verified: refuses client-side, exit 2 |
| Captcha required (`12015`) | stops with exit 5; it does not attempt to solve or route around it |
| Risk control (`-352` / `-412`) | exit 8, and it does not retry the send |
| After a send | re-reads the reply floor (a reply) or the flat feed (a top-level comment); a success code that cannot be read back reports "NOT verified" (exit 6) and lists the checks it tried, because Bilibili can shadow-hide a comment |

Deliberately **not** implemented: video upload (a multi-stage UPOS flow behind the creator centre plus
an account review gate — precisely the area Bilibili's 2026 legal action covered) and audio or video
download (a copyright decision for the user to make with their own tools).

Neither skill likes, favourites, coins, or subscribes, and neither evades risk control: on `-352`,
`-412`, `-799`, or `-509` it reports the block and stops.

## Cookie

`--cookie-file <path>` or `BILI_COOKIE_FILE` pointing at a `name=value; ...` string. SESSDATA is a
full login credential: keep it out of the repository and out of the conversation. The script logs the
cookie **names** it loaded, never the values.

## Layout

```
assets/bili-read/SKILL.md
assets/bili-read/scripts/bili.py
assets/bili-post/SKILL.md
assets/bili-post/scripts/bili_post.py
```

## Checking it without a network

From the repository root:

```sh
python tests/bili_offline_test.py
python tests/bundle_check.py dsh-bilibili-toolkit
```

The first runs the offline suite for both scripts: the transport and the sleeper are replaced, so WBI
signing, compressed danmaku bodies, the ~1200-item feed cap, comment pagination, refusal-versus-empty
handling, exit codes, and cookie safety are all exercised without a request leaving the machine. An
accidental real request fails the run rather than slowing it down. The second checks what the bundle
would ship. A failing suite exits non-zero.

Skill bodies and scripts are re-read from this directory, so editing either file needs no reinstall.
**Adding a new skill directory does need a remount at a new version**: installing the same version is
a no-op (`already-installed`) and does not refresh the catalog, which is how `bili-post` finally
appeared after the version went to 1.1.0.
