---
name: bili-post
description: "Compose one Bilibili comment and, only on an explicit --yes, send it with the user's own logged-in cookie; it then re-reads the thread to check the comment is actually visible. Dry-run by default. For when the user asks you to reply to a video or a comment in their name."
whenToUse: "Only when the user explicitly asks for a post to be written. Never as an automatic reaction to reading a video."
---

# Bilibili comment posting

This writes to a public platform **as the user's account**. Treat every call as irreversible.

## Rule for the agent

1. Draft the text, then run it **without** `--yes` and show the user the exact dry-run output.
2. Only after the user approves that exact wording may you add `--yes` — and if you are not sure they
   approved these words rather than a draft, ask again.
3. Never invent a cookie and never ask the user to paste one into the conversation — a pasted cookie
   lands in the session log and is no longer secret. Ask only for a **path** to a cookie file, and
   check only that the required names are present. If a cookie does get pasted, do not repeat it or
   write it to disk for them; tell them to rotate it.
4. One send per approval. Do not loop, batch, or "also reply to the top three comments" without asking.

## Run it

```sh
python scripts/bili_post.py --bvid BV1GJ411x7h7 --message '要发的文本'
python scripts/bili_post.py --bvid BV1GJ411x7h7 --message '回复内容' --reply-to 3760801399 --cookie-file <path> --yes
```

The dry run resolves the aid, shows length and text, and sends nothing. Without a usable cookie it
refuses to send and exits 2 (verified); text over 1000 characters is refused client-side.

## What stops it on purpose

- **Captcha (`12015`)**: the endpoint is asking a human. The script exits 5 with that message. Do not
  retry, do not look for a way around it, and do not fabricate fingerprint headers — tell the user to
  finish the verification in a browser.
- **Shadow ban**: a `code 0` with an rpid does **not** mean the comment is publicly visible. The script
  re-reads the reply floor and reports `NOT verified` when the rpid cannot be found; exit code 6 means
  "sent but unconfirmed". Report it that way — never claim a post is live on a success code alone.
- **Flooding (`12051`, `-509`)** and risk-control codes (`-352`, `-412`): stop and report. A
  risk-control code returns exit 8, distinct from an ordinary `code != 0` refusal (exit 4), because the
  correct response to one is to wait and the correct response to the other is to fix the request.

## Reading the comment back

The check depends on what was sent, and the script prints every check it tried:

- a reply under `--reply-to <rpid>` is looked for in the children of that root (`x/v2/reply/reply`);
- a top-level comment is looked for in the flat hot feed (`x/v2/reply`, pages 1-2), because a comment is
  not a child of itself — checking its own reply floor would report "not found" for a comment that is
  perfectly visible.

So `NOT verified` (exit 6) means "accepted, and not readable back through the two anonymous feeds this
client checks". It does not prove the comment is hidden: it may be pending review or simply outside the
pages sampled. Reading it back with the user's own cookie, or in the app, is the only confirmation —
and that read-back path has not been tested against a real send from this repository.

## Out of scope

Video upload is not implemented here. Bilibili's upload path is a multi-stage UPOS flow behind the
creator centre, the account review that follows is a separate gate, and automation there is exactly the
territory their 2026 legal action targeted. Downloading audio or video is also not implemented: that
is a copyright decision for the user to make with their own tooling.
