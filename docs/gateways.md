# Gateways

The relay speaks OneBot 11 (plus Satori and Telegram). It does not ship, bundle or require any gateway, and
every package build forbids third-party gateway bytes (`scripts/build-release.mjs`, the `vendor/` rule). This
page is about what sits on the other side of that socket, and what each choice commits you to.

## Know which one you are talking to

```sh
node scripts/gateway-dialect.mjs --url http://127.0.0.1:3000 --token "$ONEBOT_TOKEN"
```

```
gateway @ http://127.0.0.1:3000
  identified : LuckyLilliaBot (formerly LLOneBot) (app_name "LLOneBot") [ok]
  version    : 9.0.13 protocol=v11
  session    : logged out (retcode 0, online false)
  message_id : number
  X-Signature: yes, events are signed
  dotted api : no
  advice     : inbound events arrive signed with X-Signature…
```

It calls only `get_status`, `get_version_info` and `.get_login_info`, all of which answer **while logged out**,
so running it against a gateway holding a live session cannot touch a conversation. Exit code 0 identified,
2 could not reach it, it is not a gateway, or it refused the token — and those three are reported as different
answers, because "403" and "404 with HTML" send you debugging completely different things.

The vendor markers are read out of distributions on this machine, not from memory:

| gateway | what `get_version_info` reports | where that string lives |
|---|---|---|
| LuckyLilliaBot / LLOneBot | `app_name: "LLOneBot"` | `vendor/llbot/bin/llbot/data/plugins/@luckylillia-dev/plugin-onebot11/lib/chunk-ZRXPNJWJ.js:2321` |
| NapCat | `app_name: "NapCat.Onebot"` | `napcat/NapCat.Shell.Windows.Node/napcat/napcat.mjs:79012` |
| SnowLuma / SnowCat | `app_name: "SnowLuma"` | `snowluma/SnowLuma-v2.1.1-win-x64/index.mjs:7387` |

Note that LLBot still reports the **old** `LLOneBot` name. Matching on the project's current name alone misses
it, which is the kind of bug a fingerprint table made from recollection gets wrong.

## What each route costs

| | signing service | inbound auth | account risk | verified here? |
|---|---|---|---|---|
| **LuckyLilliaBot (NTQQ protocol)** | yes — hosted Auth Token, `auth.luckylillia.com` or `llbot.wumiao.wang` | `X-Signature: sha1=HMAC-SHA1(raw body, token)`, no Authorization header | personal QQ account, ToS violation | the HTTP shape and the signature are verified against the gateway's own code; **no account login was ever completed from this repository** |
| **QQ official bot (Satori)** | no | Satori bearer token | none beyond the platform's own bot rules | adapter implemented and unit-tested; **never spoken to a real Satori server** |
| **Telegram** | no | bot token + webhook secret | none | adapter implemented, 182 offline checks; **never round-tripped to the Bot API** |
| **NapCat** | bundled by the gateway itself | bearer only, no event signature ⚠ (HTTP-client event shape unverified — no login yet) | personal QQ account | **Shell booted here 2026-12-19, no account login.** The bundled core is `qq-chat 9.9.31-49738`; it runs without an installed client once a version `config.json` is supplied (see `findings.md`). The injection launchers were not used: the registry install is gone and the leftover client is 9.9.36 against a 9.9.22 patch package. Protocol signing against the current server is still unverified |
| **SnowLuma / SnowCat** | bundled | bearer only, auto-generated `accessToken`, HTTP 3000 / reverse WS 3001 | personal QQ account | **not run here.** The project went private in 2026-11 after a legal letter |

## Why signing shows up at all

OneBot 11 is a transport spec; it says nothing about how the QQ protocol handshake is signed. A gateway that
reimplements the protocol (pure-protocol mode) has to produce signatures, and that is what the Auth Token
buys. A gateway that borrows the official client — injection into a running QQNT, or a shell bundling its own
client copy — gets signing for free, which is why older setups needed no token.

Neither path makes the account safe. Personal-account automation is against Tencent's terms, and three of the
gateways that made it easy were shut down, archived or made private during 2026 (see `DISCLAIMER.md`). If you
are building something to last, the official-bot route is the only one in that table with no ToS exposure.

## What this repository will not do for you

- It will not download, build or run a gateway binary on your behalf when that binary is a modified third-party
  distribution and the session it holds is a real account. There is no upstream digest to check it against, so
  "it works" and "it is what you think it is" are different questions and only you can answer the second.
- It will not attempt to bypass a client's integrity checks. `9.9.36` signs four of its own files and ships its
  core as V8 bytecode; getting around that is not adapter work, it is cracking, and it is the specific thing
  that drew the legal letters.
- It will not send to third parties on your behalf without an explicit decision from you about what they are
  being told.
