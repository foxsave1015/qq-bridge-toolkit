# QQ Toolkit

[![CI](https://github.com/foxsave1015/qq-bridge-toolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/foxsave1015/qq-bridge-toolkit/actions/workflows/ci.yml)

> **EXPERIMENTAL · NOT FOR PRODUCTION · RESEARCH AND PERSONAL USE ONLY**
>
> Automating a personal QQ account violates Tencent's terms of service and can get the account restricted or
> permanently banned. Three gateways in this ecosystem were shut down or archived in 2026, one after a legal
> letter. This code is substantially **AI-assisted**; its claims are backed by 1136 reproducible offline
> checks and mutation testing rather than by being finished software. Use a throwaway account, read
> **[DISCLAIMER.md](DISCLAIMER.md)** first, and do not run this if that risk is not yours to take.

Connect a QQ account to a self-hosted chat model: an inbound OneBot 11 webhook, one conversation per QQ
chat, and the answer sent back. Ships two independent ways to run the model side — a standalone relay that
touches nothing else, and a plugin that drives a DeepSeek Harness session.

Everything here is local-first: the model endpoint, the transcripts, and the tokens stay on your machine.

## Status, honestly

| Piece | State |
|---|---|
| `qq-bot/qq_relay.mjs` — DSH-free relay | working; 1136 offline Node checks across 17 suites in this repository, plus 326 Python tests in the separate [bilibili-toolkit](https://github.com/foxsave1015/bilibili-toolkit) — and at start-up it verifies `llm.model` against the endpoint's `/models` catalogue (`modelProbe`, default on), because probing the local engine found that an unknown model returns HTTP 200 with a fabricated answer. On the Anthropic Messages route (`llm.api: "anthropic"`, DeepSeek's account channel) the probe is skipped: that listing rejects the account token, so probing it would only log a false warning |
| rich replies (image / sticker / quote / mention / voice / video / file / face) | works; confined by a media-root whitelist, 39 parser checks |
| platform adapter layer | works; `qq-bot/core/bus.mjs` defines the contract and enforces declared capabilities. `config.platform` selects the adapter — onebot11 (QQ webhook), satori (QQ official bot, WebSocket), telegram (webhook **or** long-poll, which the relay now drives on an interval and can stop). An unknown platform name is a start-up error that lists the valid ones. Telegram has 182 offline checks; it has **never round-tripped to the real Bot API** here, so those are contract evidence, not service evidence |
| per-chat personas, model routing, long-term memory, scheduler | implemented, covered offline, and **called by the relay** (personas 64, routes 44, memory 115, schedule 174); every message the relay answers runs through the wake gate and the limiter |
| vision (image understanding) and ASR | **opt-in, and wired into the reply path** (`vision.enabled`, `speech.enabled`): an inbound image becomes `[image: …]` and a voice message becomes `[voice transcript: …]` **as user content**, before the chat model sees them. A down or unconfigured provider costs the caption, never the answer, and nothing is invented in its place (media 73, speech 67, and 14 wiring checks in `tests/relay_test.mjs`). No hosted vision or ASR provider has been called from this repository, so those integrations stay unverified. |
| Satori adapter (official-bot route) | wired: `"platform": "satori"` selects it, inbound events arrive over the adapter's own WebSocket stream through the same pipeline (allowlist, wake gate, limiter, debouncer), and the HTTP route answers **501 with a reason** instead of a misleading 401. 32 offline checks plus ingest assertions in `tests/relay_test.mjs`. **Never spoken to a real Satori server** from here. |
| wake policy, rate limits, burst merging | works; 53 checks in `tests/policy_test.mjs` — unaddressed group chatter costs nothing, a burst of three messages becomes one model call, repeated failures back off |
| `dsh-onebot-bridge/` — Harness plugin | working, 44 checks pass; route confirmed live on a running Harness |
| Gateway wiring to LuckyLilliaBot v9.0.13 | installed and configured, event signing verified against the gateway's own source |
| **End-to-end with a real QQ account** | **measured once** (2026-12-20, on this machine): a logged-in real account, through a locally installed gateway, into the relay, out to DeepSeek's account channel and back — one private-chat round trip at 796 ms. The signing-service route is still unwalked: LuckyLilliaBot needs an Auth Token that is an external account. This run used a different gateway already installed here; its upstream has stopped shipping, so it works today and promises nothing about tomorrow |

Everything up to that line has been executed and measured; the signing-service route is the distance that remains.

## What the bot can and cannot send

Checked against the gateway's own shipped code (`node scripts/probe-gateway-actions.mjs`), not from memory:

| Capability | Status | How |
|---|---|---|
| text, mentions, built-in QQ faces | works | `[at: 12345]`, `[at: all]`, `[face: 178]` |
| images from a local library or by URL | works | `[sticker: thumbs-up]`, `[image: https://…]` |
| quoting the message being answered | works | `[reply]`, automatic in groups |
| voice, video, files | works | `[voice: <file>]`, `[video: <file>\|url]`, `[file: <file>]` (standard OneBot 11 fields) |
| inbound photos / voice notes | described, not read | an image or voice message still becomes a turn: `[user sent an image; the relay does not read image content]` |
| JSON cards, merged forwards, screen effects | gateway accepts the types; the relay does not emit them | their action parameters appear in nothing shipped here, so nothing was guessed |
| **posting to QQ Zone (空间动态)** | **not available** | measured: scanning the installed gateway's 1052 js files finds **zero** protobuf definitions and zero helpers for `SQQzoneSvc.shuoshuo`/`publishmood`; the 67 mentions are all strings in signature/risk cmd lists. There is nothing to expose — that would mean implementing Qzone publishing inside the gateway, unverifiable without a logged-in account |

Local image/voice/video/file paths are refused unless they sit under a configured `mediaRoots`. That is a
security boundary, not a convenience: the parsed text comes from a model anyone on QQ can steer, and an
unguarded `[file: C:\Users\…\secrets.txt]` would make your account upload local files.

## Layout

```
qq-bot/                the relay: webhook in, model call, send_msg out (no Harness session)
dsh-onebot-bridge/     Harness plugin doing the same job through a session   [link-installed]
dsh-code-toolkit/      repo-map / change-review skills                      [link-installed]
scripts/               install-llbot.ps1, set-ob11-token.mjs, qq-stack.ps1
tests/                 relay tests, bundle checks, probes
.bridge-test/          self-contained harness for the bridge (mock gateway)
docs/                  handoff.md (running log of what was measured), qq-setup.md, findings.md
vendor/                third-party gateway, created by scripts/install-llbot.ps1, not committed
```

The two `[link-installed]` directories are referenced by absolute path from the Harness profile, so
they cannot be renamed or moved without re-linking. See [CONTRIBUTING.md](CONTRIBUTING.md).

The Bilibili bundle is not in this tree. It lives in [`bilibili-toolkit`](https://github.com/foxsave1015/bilibili-toolkit)
and is linked into the profile from there under its published name `dsh-bilibili-toolkit`; on this machine
that checkout sits next to this repository, at `../bilibili-toolkit`. The split is deliberate — different
platform, different risk surface, and its own Python test suites — and nothing here points into it.

## Requirements

- Node.js ≥ 22.13 (the relay uses only built-in `fetch`, `node:crypto`, `node:http`). If it is not on
  `PATH`, copy `scripts/local.example.ps1` to `scripts/local.ps1` and set `NODE_BIN` there; `local.ps1` is
  gitignored so per-machine paths never land in the repository.
- An OpenAI-compatible chat endpoint. Tested against a local llama.cpp-style server on
  `http://127.0.0.1:8080/v1`. Or set `llm.api: "anthropic"` for an Anthropic Messages endpoint —
  DeepSeek's account channel (`https://api.deepseek.com/anthropic`, `x-dsh-auth-token` header) is
  measured working; the config shape is in `docs/qq-setup.md`, step 2.
- A OneBot 11 gateway. As of 2026-12 the only one still shipping releases is **LuckyLilliaBot** (formerly
  LLOneBot). NapCat ended, SnowLuma was taken private under a Tencent legal letter, and SnowCat was
  archived three days after it opened — details and evidence in [docs/findings.md](docs/findings.md).
  Ended upstream does not mean dead on your disk: the measured real-account round trip in the status
  table went through a NapCat install that was already on this machine. It works today; do not plan
  around it working next year.
- For the Harness route: DeepSeek Harness Desktop or CLI with a profile you can patch.

## Packages

Three archives on every [release](https://github.com/foxsave1015/qq-bridge-toolkit/releases), with `SHA256SUMS.txt`:

| package | contents | who it is for |
|---|---|---|
| **easy**(懒人包) | the relay, the scripts, and a Chinese first-read guide (`SETUP.md`) | you want to run it, not read a repository |
| **lite** | same payload, English guide | you want to run it and will read the docs |
| **full** | the whole tree including the 16 test suites and the Harness bundles | you want to verify the claims yourself |

All three are built by `node scripts/build-release.mjs` from this repository, refuse to publish if a document
is missing or a binary sneaks in, and are byte-reproducible under a pinned `--stamp`. Unpack what you download
and check it against `SHA256SUMS.txt` before running anything; `docs/releases.md` explains why.

## Quick start

```sh
# 1. install the gateway (download + SHA-256 check against GitHub's reported digest; starts nothing)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1

# 2. configure the relay: model id, prompt, allowlist
cp qq-bot/relay.config.example.json qq-bot/relay.config.json   # then edit

# 3. start both halves
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 start

# 4. give the gateway and the relay one shared token (reads ONEBOT_TOKEN / the .env candidate list, never prints it)
node scripts/set-ob11-token.mjs

# 5. log a QQ account in at http://127.0.0.1:3080  <- requires a signing-service Auth Token
```

`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 status` shows which ports are open and how much memory the stack costs.
Until a QQ account is logged in, the gateway's OneBot 11 HTTP server stays closed by design.

## Commands the bot answers without spending tokens

Sent in chat, prefixed with `/`. Non-allowlisted chats can only reach `/help` and `/pair`.

| Command | Who | Effect |
|---|---|---|
| `/help` | anyone | list of commands |
| `/status` | anyone in the allowlist | endpoint, reasoning mode, call count, token in/out, latency, open listen windows |
| `/listen [minutes]`, `/listen off` | any allowlisted chat | answer unaddressed messages in this chat for a while (max 30; costs tokens) |
| `/forget` | any allowlisted chat | drop this chat's stored context |
| `/allow <qq>`, `/allow group:<id>` | owner | add to the allowlist |
| `/ignore <qq>`, `/ignore group:<id>` | owner | remove, and invalidate pairing codes minted for it |
| `/pair` | owner | print a one-time code valid 10 minutes |
| `/pair <CODE>` | anyone | use an owner's code to allow the current chat |
| `/who` | owner | list allowed chats |

Wake policy in groups: a message must @ the bot, match a `nicknames` entry, arrive inside a `/listen`
window, or be sampled by `wakeProbability` (default `0`, i.e. never). Everything else is recorded in a
bounded buffer and handed to the model on the next wake, so the bot still knows what it missed.

## Configuration

| File | Purpose |
|---|---|
| `qq-bot/relay.config.json` | listen host/port, gateway URL, `allowFrom`, model endpoint and id, `systemPrompt`, reply cap. Gitignored; keep the example committed. |
| `ONEBOT_TOKEN` (env) or a `.env` file | the shared secret. Looked up in this order: `QQ_TOOLKIT_ENV`, `envFile` from the config, `qq-bot/.env`, `~/.env`, `~/.dsh/.env` — so an install without the DSH framework needs nothing but one of the first three. It is both the bearer value the relay sends and the HMAC-SHA1 key the gateway signs webhook bodies with. At start-up every variable in those files is also seeded into the environment (the real environment always wins), so model credentials like `DEEPSEEK_ACCOUNT_TOKEN` can live there too. Never put secrets in a config file that gets committed. |
| `vendor/llbot/bin/llbot/data/instances/default/plugins.json` | the gateway side, written by `scripts/set-ob11-token.mjs`. |

Two inbound auth forms are accepted, because real gateways differ: `Authorization: Bearer <token>`, and
`X-Signature: sha1=<HMAC-SHA1 of the raw body>` keyed with the same token (what LuckyLilliaBot and
LLOneBot send, with no Authorization header at all). Comparison is constant-time.

## Related projects

- [`model-x-ray`](https://github.com/foxsave1015/model-x-ray) — conformance probes for OpenAI-compatible
  endpoints in agent shape (tool-call streaming, `tool_choice`, `json_schema`, reasoning separation, usage,
  error semantics). It is what found the unknown-model fabrication that this relay now checks at start-up.
- [`bilibili-toolkit`](https://github.com/foxsave1015/bilibili-toolkit) — a separate repository for
  Bilibili; no shared code in either direction.

## Testing

The commands below assume `node` is on your `PATH`. It is not on every Windows install — if `npm run test`
fails with `'node' is not recognized`, call the interpreter directly: `C:\path\to\node.exe scripts/count-checks.mjs`.
CI sets the PATH itself, which is exactly why a documented command can pass in CI and fail on your machine.


The suite is measured, not just counted. `npm run test:mutation` breaks the source on purpose and requires
the tests to go red; the current kill rate is **100% (53 of 53 mutants)**, and `docs/quality.md` explains
what it took to get there — including the one mutant that had to be replaced because no suite could ever
have killed it. That process found 38%-coverage claims, an OR-assertion that masked dead
code, and four shipped bugs — read it before trusting any green badge here.

```sh
node .bridge-test/harness.mjs     # 56 checks: auth both ways, size cap, allowlist, session per chat,
                                  # busy queue, reply shape, truncation, data.text segments,
                                  # silent error turns, unset-preset warning
node tests/outbound_test.mjs      # 39 checks: segment parsing, media-root confinement, traversal, urls
node tests/onebot11_test.mjs      # 22 checks: declared capabilities, every part kind mapped or refused loudly,
                                  # face ids that must be integers or nothing goes out
node tests/policy_test.mjs        # 53 checks: wake decisions, dedupe, listen windows, debouncing,
                                  # rate limits and cooldowns, webhook signature forms
node tests/relay_test.mjs         # 144 checks: guards, wake policy, dedupe, self-echo, /listen, pairing
                                  # codes, chunk splitting, usage counters — all offline
python tests/bundle_check.py dsh-onebot-bridge

node tests/relay_handshake.mjs    # manual: a real signed event into a running relay
node tests/relay_test.mjs --real  # manual: one round trip against the configured model endpoint
```

Every suite above runs offline against a mock gateway and a scripted model server, so CI needs no GPU, no QQ
account and no model endpoint. `relay_test.mjs --real` prints the measured latency when you do have one.
`npm run test:counts` re-runs everything, re-runs the mutation table, and fails the build when any document
states a number the measurement disagrees with — including a suite that is counted here but not run by CI.

The gateway on the other side of the OneBot 11 socket is not part of this repository and never ships in a
package: see [docs/gateways.md](docs/gateways.md) for what each option costs, and
`node scripts/gateway-dialect.mjs` to find out which one you are actually talking to.

## Security model

See [docs/privacy.md](docs/privacy.md) for the data-flow table: a local model closes one disclosure path
(inference), while QQ servers, the signing service, the model endpoint and any optional vision/speech/
embedding provider are four others. `scripts`-level verification commands are in that file.

Fail-closed on every axis, by default rather than by configuration:

- No token in the environment ⇒ the inbound route answers `503`.
- Empty `allowFrom` ⇒ every sender is ignored, and the ignored id is logged so you can copy it.
- Replies truncated to `maxReplyChars`; request bodies capped (`maxBodyBytes`, default 64 KiB).
- Gateway listeners bind `127.0.0.1`; nothing here opens a public port.
- The relay has **no tool execution**: a QQ message can only produce a chat reply. That is deliberate.
- The bridge route is different in kind — a Harness session can have shell and file tools. Treat it as
  remote code execution: keep `workspacePath` a scratch directory and `allowFrom` to your own ids.

## Risk and compliance

QQ automation through third-party clients is against Tencent's terms. Accounts used this way can be
restricted or banned; run a throwaway account, not your main one. The upstream projects that made this
possible have been shut down or driven underground precisely because of that pressure.

This repository contains no QQ client, no protocol implementation, and no signing service. It talks to a
gateway you install yourself, under that gateway's own license (LuckyLilliaBot is GPL-2.0 and
source-available for non-commercial use; read its terms). `scripts/install-llbot.ps1` verifies that a
download matches the digest GitHub reports for that release asset — that is a corruption/tamper check,
not an attestation of authorship, and the Desktop binary ships unsigned.

## Notes for your own setup

`docs/handoff.md` is the operator's running log for one specific machine: measured numbers, dead ends,
the exact commands that worked, and which claims are still unverified. It is written in Chinese and is not
portable guidance — read `docs/qq-setup.md` for that.

## License

MIT — see [LICENSE](LICENSE). It covers only the code in this repository.
