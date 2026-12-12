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
| `search` | yes | WBI-signed with an unsigned retry; empty can mean risk control. |
| `subtitles` | **no** | Needs a cookie file with SESSDATA; without one the script exits 4 and says why. |

Those caps were measured against the live endpoints, not copied from documentation. The skill states
them so an agent never reports "the video has 3 comments".

## `bili-post` — writes as your account

| Behaviour | Status |
|---|---|
| Dry run unless `--yes` | verified: nothing is sent |
| `--yes` without SESSDATA + bili_jct | verified: refuses, exit 2, no request sent |
| Text over 1000 characters | verified: refuses client-side, exit 2 |
| Captcha required (`12015`) | stops with exit 5; it does not attempt to solve or route around it |
| After a send | re-reads the reply floor; a success code that cannot be read back reports "NOT verified" (exit 6), because Bilibili can shadow-hide a comment |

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

Skill bodies and scripts are re-read from this directory, so editing either file needs no reinstall.
**Adding a new skill directory does need a remount at a new version**: installing the same version is
a no-op (`already-installed`) and does not refresh the catalog, which is how `bili-post` finally
appeared after the version went to 1.1.0.
