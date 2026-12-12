# Findings

Measured facts, with how each was established. Nothing here is a recollection of upstream documentation;
⚠ marks the items that are second-hand or still unproven.

## Gateway ecosystem, re-checked 2026-12-12 (GitHub API + Pages, live)

| Project | State | Evidence |
|---|---|---|
| `NapNeko/NapCatQQ` | ended 2026-11-12 | README reduced to `## Ending`, no releases |
| `SnowLuma/SnowLuma` (official) | **gone** | `api.github.com/repos/SnowLuma/SnowLuma` → 404; `snowluma.github.io` → GitHub Pages 404 |
| SnowLuma in general | taken private 2026-11-09 after a Tencent legal letter | community reposts of the announcement ⚠ |
| `TomyJan/SnowLuma`, `XingYunStar/snowluma`, `zhx57/SnowLuma`, `venti1112/snowluma`, `baixiangyuan/SnowLuma` | **third-party mirrors, not upstream** | metadata read live: `TomyJan/SnowLuma` has `created_at == pushed_at == 2026-11-09`, 694 stars against 1213 forks, `has_issues: false`, license `NOASSERTION`; its `v2.4.2` body says only "Sync Official" and carries a 43 MB `win-x64.zip` with 110,203 downloads. A mirror owner can upload any bytes under any asset name, so these are unusable as a distribution channel. |
| `DandanLLab/SnowCatQQ` (the announced successor) | archived | `archived: true`, last push 2026-11-14, opened 2026-11-11 |
| `Derpyu520/qq-bridge` | archived | `archived: true` |
| **`LuckyLilliaDev/LuckyLilliaBot`** (ex-LLOneBot) | the one still shipping | `LLOneBot/LLOneBot` answers with a redirect to this repo — rename evidence; 4071 stars, last push 2026-12-09, GPL-2.0, latest release v9.0.13 |

Practical consequence: any guide that tells you to install NapCat or SnowLuma is stale, and any GitHub
search hit named "SnowLuma" is a mirror.

## OneBot 11 on LuckyLilliaBot, read from the shipped code

Installed by the plugin market as `@luckylillia-dev/plugin-onebot11@1.2.0`; read from
`vendor/llbot/bin/llbot/data/plugins/@luckylillia-dev/plugin-onebot11/lib/index.js` (lines 9010-9020):

```js
const msgStr = JSON.stringify(event)
const headers = { 'Content-Type': 'application/json', 'x-self-id': uin }
if (this.config.token) {
  const hmac = crypto.createHmac('sha1', this.config.token)
  hmac.update(msgStr)
  headers['x-signature'] = 'sha1=' + hmac.digest('hex')
}
```

- Inbound webhooks carry **no `Authorization` header**. Anything that authenticates incoming events by
  bearer token alone will reject every message from this gateway.
- The signature is HMAC-**SHA1** over the raw JSON body, keyed with the connection's `token`.
- The HTTP server and forward WebSocket do accept `Authorization: Bearer <token>` or `?access_token=`;
  failures return `403` or close code `1008`.
- `emitEvent` returns early unless an account is active, so ports 3000/3001 stay closed before login.
- Four connection types exist (HTTP service, forward WS, reverse WS, HTTP POST webhook). Defaults: HTTP
  `127.0.0.1:3000`, forward WS `127.0.0.1:3001`, WebUI `127.0.0.1:3080`. Binding `0.0.0.0` without a
  token makes it refuse to start.

## The message-segment trap

OneBot 11 text segments are `{ "type": "text", "data": { "text": "…" } }`. Hand-written test payloads
commonly use `{ "type": "text", "text": "…" }`. Code that reads only `part.text` parses real messages to
an empty string and then, if it returns early on empty text, **fails silently**: HTTP 200, no error, no
reply. This bit both components here and was only caught by replaying an event in the gateway's real
shape. Accept both forms.

## Login prerequisite

Personal-QQ login through this gateway — `direct` **and** `native` — requires a signing-service Auth
Token; the gateway prints that itself at start:
`auth_token not configured, get one at https://auth.luckylillia.com`. Alternative line:
`llbot.wumiao.wang`. The official-bot and Telegram adapters need no such token. ⚠ Third-party tutorials
claim new registrations closed around 2026-11; this could not be verified (the site is a client-rendered
SPA).

## Bilibili endpoints (measured earlier on this network, still treated as valid)

- Danmaku: `comment.bilibili.com/{cid}.xml`, anonymous, deflate-compressed, caps near 1200 items.
- Comments: unsigned returns ~3 hot comments only (`sort=0` and `pn=2` come back empty); with WBI signing
  it is 20 per page and pages continue. Nested replies via `x/v2/reply/reply` read anonymously (one thread
  with 2331 replies measured).
- Subtitle bodies require `SESSDATA`: anonymous `player/wbi/v2` returns 0 subtitles and `view` leaves
  `subtitle_url` empty.
- A rejected signature is not reported as an error code: it answers `code 0` with `data.v_voucher`.
- Availability of the two signed comment feeds varies per source IP (one gave `-403`, another `code 0`),
  so the client tries both.
- `x/space/wbi/arc/search` returns `-412/-412`-class风控 with wbi plus a fresh `buvid3`; not implemented.
- After `-352`/`-412` the whole IP/fingerprint cools down, hence the default `--sleep 1.5`.
- The WBI mixin table (64 entries) came from a snapshot of `bilibili-API-collect`, a repo taken down on
  2026-01-28 after a Bilibili legal letter.

## DeepSeek Harness extension points (source-verified)

- `@deepseek-ai/dsh-webhook` is not bundled with Desktop.
- MCP cannot deliver inbound pushes: Harness is an MCP client.
- `CreateAgentOptions.sessionId` is required and minted by the caller.
- `ctx.webServer.register` yields a synchronous disposer and takes a plain node `http` handler — there is
  no WebSocket upgrade hook, which is why the bridge is webhook-shaped.
- The Desktop web server binds an OS-assigned port on every launch.
- Skill text edits take effect without reinstalling; adding a skill directory needs a version bump and
  reinstall, because installing the same version is a no-op.

## Tooling quirks observed on this machine (not portable)

- PowerShell's .NET stack fails the TLS handshake to `objects.githubusercontent.com` (release downloads)
  while `api.github.com` works. `curl.exe` (Schannel) handles both. Any download path here should use curl.
- Unauthenticated GitHub API quota is 60 requests/hour per IP, and one repo record is ~3.5 KB of JSON.
- `node` is not on `PATH`; the repository therefore takes `NODE_BIN` and otherwise looks at `PATH`.
- The editing tool in this environment has twice reported the opposite of what actually happened to a
  file, so every documentation edit here was re-read with `grep` before being called done.
