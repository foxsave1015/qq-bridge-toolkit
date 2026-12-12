# OneBot bridge (QQ)

Inbound QQ message → one Harness session per chat → answer posted back. It is a Host plugin, not an
MCP server: DSH is an MCP *client*, so an MCP connection cannot deliver an inbound push that wakes a
session. Only a route on the Host web server can.

## What this costs you, stated plainly

- **QQ side**: every non-official gateway drives QQ over a third-party protocol. That is against
  Tencent's terms and the account can be rate-limited, restricted, or banned. Nothing here is official,
  and the risk belongs to whoever runs the bridge account. As of 2026-12-12 NapCat has ended
  (repo cleared, 2026-11-12) and SnowLuma went private after a Tencent legal letter (2026-11-09); the
  gateway still shipping releases is **LuckyLilliaBot**, the renamed LLOneBot.
- **Harness side**: an inbound chat message can make an agent act in a workspace — with tools, that is
  remote code execution. Keep `workspacePath` a scratch directory you do not mind an agent touching,
  and keep `allowFrom` to your own ids.

The defaults refuse both directions: no `tokenEnv` → route answers `503`; empty `allowFrom` → every
message is ignored and only logged.

## Configure

Edit the `onebot-bridge` row's config (Plugins, or your profile patch):

| Field | Meaning |
|---|---|
| `onebotUrl` | Where to POST `send_msg` (your OneBot HTTP server). |
| `path` | Inbound path on the Harness web server, default `/onebot`. |
| `tokenEnv` | **Name** of the environment variable holding the shared token. The token itself never lives in the patch. Inbound is accepted with `Authorization: Bearer <token>` *or* `X-Signature: sha1=<HMAC-SHA1 of the raw body>` (the latter is how LLOneBot/LuckyLilliaBot report webhooks). Outbound `send_msg` always uses the bearer form, which the gateway's HTTP server accepts. |
| `allowFrom` | `["private:123456", "group:987654"]`. Empty blocks everything. |
| `workspacePath` | Absolute directory the agent runs in. Required before real use. |
| `agentPreset` | Preset id, or omit for the profile default. |

Desktop's web server binds an OS-assigned port per launch, so point your gateway's HTTP post (webhook)
URL at the port this Harness is serving (it is the port in the GUI URL). With LuckyLilliaBot that is
`--onebot-http-post-url=http://127.0.0.1:<port>/onebot --onebot-http-post-token=<token>`, and its HTTP
server for `send_msg` is `--onebot-http-host=127.0.0.1 --onebot-http-port=3000 --onebot-http-token=<token>`
(official parameter table: <https://luckylillia.com/guide/config>). To get a stable Harness port, set
`host` and `port` on the `@deepseek-ai/dsh-host-webserver` row in your profile patch.

Set the token in the Harness process environment (`ONEBOT_TOKEN=...`); it is both the bearer value this
plugin sends and the HMAC key the gateway signs its webhook bodies with.

## Smoke-test without QQ

The route answers before any agent runs, so you can check the transport and the guards:

```sh
curl -i -X POST http://127.0.0.1:<port>/onebot -H 'content-type: application/json' \
     -H 'Authorization: Bearer <token>' -d '{"post_type":"message","message_type":"private","user_id":1,"message":[{"type":"text","text":"ping"}]}'
```

- `503` → `tokenEnv` unset or that environment variable is missing (probed).
- `401` → token mismatch.
- `200 {}` plus a logged "ignored message" → the sender is not in `allowFrom` (the safe state).
- `405` → wrong method (probed with `GET`).

On Desktop, put `ONEBOT_TOKEN=...` in `$DSH_HOME/.env` (here `C:\Users\Administrator\.dsh\.env`),
which `@deepseek-ai/dsh-credentials-local` loads into the live process environment, then restart
Harness. Installing the bundle prints a pnpm warning about unresolved peer dependencies; it is benign
for a linked local bundle — the plugin's imports into `@deepseek-ai/dsh-llm` and
`@deepseek-ai/dsh-brand` do resolve, which the running route proves.

## Verified versus untested

Probed live on the running app (v1.1.0): the plugin activates, the route registers on the Desktop web
server, `GET /onebot` returns `405`, and `POST` returns `503` while the token variable is absent from
that process — the intended fail-closed behavior.

The full round trip runs in `../.bridge-test/harness.mjs` against a mock OneBot 11 HTTP server
(40 checks, all passing on 2026-12-12):

```
node ../.bridge-test/harness.mjs
```

It drives a byte-identical copy of `index.js` (hash-checked by the setup step) with the two DSH
imports stubbed to their documented contract, because plain Node cannot load `app.asar`. Covered:
method and token guards, body-size cap, missing-token and empty-allowlist startup warnings, unknown
senders creating nothing, one session per chat with `cwd` and `agentPreset` passed through, the user
message shape, delta joining into one `send_msg`, bearer header on the way out, numeric
`group_id`/`user_id`, busy-queue notice, `turn/end` clearing busy, independent group mapping,
truncation at `maxReplyChars`, and — since v1.2.0 — the `X-Signature` webhook form (a valid signature
with no `Authorization` header is accepted and reaches the session; a forged signature, a signature over
different bytes, and a request with neither header all answer `401`).

**Still needing a restart to confirm live**: the `401` and ignored-sender branches (a token variable
must exist in the process, and `$DSH_HOME/.env` is read at boot), and a real OneBot server delivering
a genuine event and accepting a genuine `send_msg`. No QQ account and no real agent session were
involved in any test here.

**Known v1 limit**: the chat→session map lives in memory, so after a Harness restart a chat starts a
fresh session (the earlier session log stays in the sidebar). Making it durable needs a
`ctx.storageDomain` table, which is intentionally not wired up until the live path is confirmed.
