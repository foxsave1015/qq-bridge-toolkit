---
name: bili-read
description: "Read Bilibili video data with bounded output: metadata and stats, part list, subtitle availability, danmaku timing distribution and repeated lines, hot comments, keyword search, and transcripts when a logged-in cookie is supplied. For summarizing a B站 video, reading audience signal text, or finding candidate videos."
whenToUse: "When the user names a Bilibili link or BV number, asks what a video says or how people reacted to it, or asks you to find videos on a topic. Not for posting, liking, or downloading."
---

# Bilibili read

One read-only client for the public Bilibili web endpoints. It never posts, likes, or edits, and it
caps every section so a video's 150k danmaku cannot flood your context.

## Run it

Resolve `scripts/bili.py` against this skill's base directory. If `python` is not on PATH, call
`load_workspace_dependencies` and use the Python it returns (3.9+, standard library only).

```sh
python scripts/bili.py view --bvid BV1GJ411x7h7
python scripts/bili.py danmaku --bvid BV1GJ411x7h7 --top 10
python scripts/bili.py comments --bvid BV1GJ411x7h7 --top 10
python scripts/bili.py search --keyword 'LLM agent 教程' --top 5
python scripts/bili.py subtitles --bvid BV1GJ411x7h7 --lang zh-CN --cookie-file <path>
```

Shared options (`--top`, `--max-chars`, `--format json`, `--sleep`, `--cookie-file`) work before or
after the subcommand. `--format json` emits machine-readable rows for the pieces you then aggregate.

## Capability limits measured on this endpoint set

Read these before you conclude anything from a short result:

- **Danmaku**: the `comment.bilibili.com/{cid}.xml` feed returns roughly the most recent ~1200 items,
  not all of them. The video may report 150k danmaku; your sample is 1200. The script prints the
  count it actually got — say "in the fetched sample" when you characterize it.
- **Comments**: a WBI-**signed** request pages the feed at 20 comments per page (measured: 40 across
  2 pages, `is_end=false`), and reply floors are readable anonymously once signed (one comment
  reported 2331 replies, its first 10 fetched). **Unsigned** is a different story: only about the top
  3 hot comments come back and chronological order returns nothing — so "fetched 3" means the request
  was unsigned, not that the video has 3 comments. Both signed feeds are tried because availability
  moves with IP and risk state: the same endpoint measured `code 0` from one network and `-403` from
  another. Use `--pages` to walk deeper, `--threads` for reply floors, `--new` for chronological.
- **Subtitles**: `x/web-interface/view` lists the available languages but its `subtitle_url` fields are
  empty for an anonymous request, and the anonymous player response lists **zero** subtitles. Only
  `subtitles` with a cookie returns a transcript; the script exits 4 and tells you so. Treat the
  cookie path as unverified until you run it with your own cookie. The player response carries a
  `need_login_subtitle` flag, and each entry's URL is a signed `auth_key` link, so fetch the body
  right after listing it rather than caching the URL. AI subtitles arrive as their own language
  entries — there is no separate translate call to build.
- **Search**: signed (WBI) with an unsigned retry. An empty result list can also mean risk control, so
  retry once before reporting "no videos found".
- **Risk control**: `-352` / `-412` mean the request was rejected as automated, `-799` / `-509` mean
  flooding, and `-403` on a comment feed usually means the signature or the permissions behind it are
  not accepted. A **rejected signature can also arrive as `code 0` with a `v_voucher` field**, which
  the script turns into an error rather than reporting an empty success. After a risk-control code the
  whole IP or device fingerprint is cooled down for a while, so **do not retry in a loop, keep
  `--sleep` at 1.5s or above, and never add cookies, headers, or fingerprint values to evade a
  block** — report the block to the user instead.

## Compliance

Bilibili publishes no open API for this access. On 2026-01-28 it had counsel send a takedown against
the community endpoint reference repository, describing the systematic collection and publication of
non-public API call logic, parameter structure, access control and authentication mechanisms as
infringing, and that repository was archived. Treat every endpoint here as unofficial, subject to
change without notice, and governed by Bilibili's terms.

This client is read-only and will stay that way: no posting, commenting, liking, or uploading, and no
audio or video download. It also does not solve captchas, forge device fingerprints, or work around
`v_voucher` challenges — when Bilibili blocks a request, the correct action is to stop and say so.
Content you read is still someone's work: quote and summarize within the user's purpose, and do not
reproduce a transcript wholesale or republish it.

## Cookie handling

Subtitles need a logged-in session. Put a `name=value; SESSDATA=...` string in a file and pass
`--cookie-file <path>` (or set `BILI_COOKIE_FILE`). Treat that file as a password: SESSDATA is a full
login credential. Never paste it into the conversation, never commit it, and never echo it back —
the script prints only the cookie names it loaded, never values.

**For the agent reading this:** never ask the user to paste a cookie into chat. Ask only for a *path*.
Anything pasted into a conversation is written into the session log, which can be exported, synced, or
uploaded depending on the user's settings, so it is no longer secret. If the user did paste one, do not
repeat it, do not write it to a file yourself, tell them to sign out that session or refresh the cookie,
and continue with a path instead. Prefer the smallest cookie: `SESSDATA` alone is enough for subtitles;
do not request `bili_jct` for read work.

## Turn the output into an answer

1. `view` first: it gives cid, part list, duration, and whether subtitles exist at all.
2. If subtitles exist and you have a cookie, the transcript is the best source for "what the video
   says". Otherwise use the title, description, and `danmaku`/`comments` as audience signal, and say
   that the claim comes from reactions rather than from the audio.
3. Use `--top` to bound what you read, and quote the fetched-sample counts you saw.
4. Multi-part videos: pass `--cid` for the part you want; the default is part 1.
