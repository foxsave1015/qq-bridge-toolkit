# Setting up the QQ path

Target: a QQ message arrives, your model answers it, the answer goes back to the same chat. Two routes
share the same gateway wiring:

```
QQ account <-> gateway (OneBot 11) <-> qq-bot/qq_relay.mjs        <- recommended, no Harness session
                               ^  <-> dsh-onebot-bridge (plugin)  <- Harness session, tools available
```

Pick one at a time. Running both on the same account makes two replies to every message.

## 1. Install the gateway

If `node` is not on `PATH` on your machine, copy `scripts/local.example.ps1` to `scripts/local.ps1` and set
`NODE_BIN`; every script in `scripts/` picks it up automatically.

```sh
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-llbot.ps1                # or -Version v9.0.13 to pin
```

It resolves the release through the GitHub API, downloads with `curl`, compares the local SHA-256 against
the digest GitHub reports for that asset, and only then extracts into `vendor/llbot`. Nothing is started.
`vendor/` is gitignored.

Do not download gateway binaries from search results or mirrors. `scripts/findings.md` explains why every
copy of the shut-down SnowLuma project on GitHub is a third-party mirror.

## 2. Configure the relay

```sh
cp qq-bot/relay.config.example.json qq-bot/relay.config.json
```

| Key | Notes |
|---|---|
| `listenHost` / `listenPort` | Keep `127.0.0.1`. The gateway posts here. Default 3200, fixed — unlike a Harness web server, which takes a random port per launch. |
| `onebotUrl` | The gateway's OneBot 11 HTTP server, default `http://127.0.0.1:3000`. `send_msg` goes here. |
| `allowFrom` | Start empty. Send yourself one message, read `ignored message from private:123456` in the log, put that id here. Format `private:<qq>` / `group:<qq>`. |
| `llm.model` / `llm.baseURL` | Your OpenAI-compatible endpoint — or the Anthropic route below. |
| `llm.api` | `"openai"` (default) or `"anthropic"`. DeepSeek's account channel speaks Anthropic Messages at `https://api.deepseek.com/anthropic` and authenticates with the account grant in an `x-dsh-auth-token` header, not a Bearer API key (a Bearer key against that host answers 401). |
| `llm.authStyle` / `llm.apiKeyEnv` | For the account channel: `"x-dsh-auth-token"` plus the env var holding the grant token. Env-file variables are loaded into the environment at start-up, so the token can sit in `.env` next to `ONEBOT_TOKEN`. `llm.clientPlatform` / `llm.clientVersion` are sent as client identity headers. |
| `llm.maxTokens` | Thinking models spend budget on reasoning before any text: measured on `deepseek-flash`, a 20-token budget returned an empty answer (all thinking), 500 returned text. Give thinking models ≥500. |
| `llm.reasoningEffort` | OpenAI route only. Set `"none"` for chat. Measured on the local 125B: without it, 200 completion tokens went entirely to `reasoning_content` and `content` came back empty; with it, 0 reasoning tokens and a 1.4 s reply. |
| `systemPrompt` | The entire personality. Nothing else is added — that is the point of the relay. |
| `mediaRoots` / `stickerDirs` | Directories the model may pull images from. A path outside them is refused and logged — this is what stops a steered model from making the account upload local files. |
| `quoteReplies` | `group` (default), `always`, or `never`: adds a reply segment referencing the inbound message id. |
| `allowImageUrls` | Whether `[image: https://…]` is accepted. Default true. |
| `maxReplyChars` | Reply truncation, default 600. |

For DeepSeek's account channel, the `llm` block looks like this (the grant token lives in `.env`, never in
the config):

```json
"llm": {
  "api": "anthropic",
  "baseURL": "https://api.deepseek.com/anthropic",
  "model": "deepseek-flash",
  "apiKeyEnv": "DEEPSEEK_ACCOUNT_TOKEN",
  "authStyle": "x-dsh-auth-token",
  "clientPlatform": "desktop-win",
  "clientVersion": "1.0.0",
  "maxTokens": 800,
  "timeoutMs": 60000
}
```

`reasoningEffort` is OpenAI-only and ignored on this route; the `/models` probe is skipped because the
catalogue refuses the account token.

## 3. One shared token

The secret lives in `ONEBOT_TOKEN` in the environment or in `$DSH_HOME/.env` (default `~/.dsh/.env`). The
same value is the bearer token the relay sends and the HMAC key the gateway signs with.

```sh
node scripts/set-ob11-token.mjs --show   # preview, token masked
node scripts/set-ob11-token.mjs          # write into the gateway's plugins.json
```

Run it after LLBot has started once with the onebot11 plugin, otherwise `plugins.json` has no such entry.
Never put the token on a command line: LLBot echoes its own argv into the log.

## 4. Start and log in

```sh
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 start
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/qq-stack.ps1 status
```

Then open `http://127.0.0.1:3080`, set the WebUI password, install and trust **NTQQ 协议**, put in the
signing-service Auth Token, and log in a throwaway QQ account:

- `native` bridges an installed official NTQQ client. Quit every leftover QQ process first; if the client
  is in a non-default directory, fill in the `QQ.exe` path by hand.
- `direct` is protocol-only and needs a simulated platform plus a signing-service Auth Token.

Both need that Auth Token. It comes from the gateway's own signing service (`auth.luckylillia.com` for the
`cf` line, `llbot.wumiao.wang` for `china`) and is an external account requirement — there is nothing in
this repository that can substitute for it. If you cannot get one, use the official-bot route in step 6.

`onebot 3000: closed` before login is expected: the plugin refuses to emit or serve events until an
account is active.

## 5. Verify

```sh
node tests/relay_handshake.mjs   # a genuinely signed event into the running relay
node tests/relay_test.mjs        # full offline suite with a real model round trip
```

Checklist:

| Symptom | Meaning |
|---|---|
| `503` from the relay | no token in the environment, or `$DSH_HOME/.env` lacks `ONEBOT_TOKEN` |
| `401` | bearer and `X-Signature` both wrong — the two sides are not sharing one value |
| `405` | wrong method; the gateway must POST |
| `200 {}` but no reply, nothing in the log | sender not in `allowFrom` (the log names the id to add) |
| `200 {}` and a reply in the log but nothing in QQ | `onebotUrl` wrong or the gateway is not logged in |
| relay logs `send_msg ... failed (model already answered)` | the model worked; delivery did not — check port 3000 |
| model replies with empty text | `reasoningEffort` is not `"none"` and the token budget went to reasoning |
| no reply, no error at all, gateway confirmed logged in | message segments: OneBot 11 uses `data.text`, not `text` |

## 6. Alternative without a signing service

LuckyLilliaBot's built-in `builtin:qq-official` adapter needs no Auth Token, but it means: an app
registration on QQ's open platform, a 5-minute passive reply window in groups, a reduced message feature
set, and **Satori on port 5600 instead of OneBot 11**. The relay does have a Satori adapter now
(`"platform": "satori"`, 32 offline checks), but it has never spoken to a real Satori server from here —
treat that route as contract-tested, not service-proven.
