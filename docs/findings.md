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

## NapCat Shell, first boot on this machine (2026-12-19, not portable)

The distribution under `Desktop/h/napcat/NapCat.Shell.Windows.Node` had never been run here. It runs now.
What that took, and what is still unproven:

- The injection launchers in `napcat/` resolve `QQ.exe` from the registry uninstall key. On this box that
  key points at an install directory that no longer exists; the only client copy left is 9.9.36-53722,
  while the patch package (`napcat/qqnt.json`) declares 9.9.22-40990. The injection route was **not
  attempted** — mismatched versions, and this repo does not bypass client integrity checks (`gateways.md`).
- The Shell root is self-contained and does not need an installed client: `index.js` points
  `NAPCAT_WRAPPER_PATH` at the bundled `wrapper.node` and the package info at the root `package.json`,
  which declares **9.9.31-49738**. That bundled core is what actually boots.
- First boot died with `ENOENT … <root>/config.json`, three worker retries, then exit. The Shell wants a
  QQNT-style version config (`baseVersion`/`curVersion`/`buildId`) at `NAPCAT_QQ_VERSION_CONFIG_PATH`.
  Writing that one small JSON with `curVersion 9.9.31-49738`, `buildId 49738` — matching the bundled
  package — fixed it. Core 4.18.42 then booted clean, no version-compatibility warning in the log.
- WebUI listens on 6099; its token is printed at startup and stored in `napcat/config/webui.json`.
  QR login was offered for the two accounts with local login history. **No login was completed by the
  tooling** — the QR was left for the account owner, and that is the intended boundary.
- WebUI API auth, read from `napcat.mjs` (4.18.42): `POST /api/auth/login` with
  `{ hash: sha256(token + ".napcat") }` (hex) returns `data.Credential`, which is **already** the base64
  string of `{Data:{CreatedTime,HashEncoded},Hmac}`. Send it verbatim as `Authorization: Bearer …` or
  `?webui_token=`. Base64-encoding it a second time gets `Unauthorized` on every later call; that cost
  one debugging round here.
- OB11 network config lives at `napcat/config/onebot11.json` (default) or `onebot11_<uin>.json`
  (per-account). The config loader reads it when the adapter initializes, and `InitOneBot` only runs
  **after login** (it fetches the logged-in user's detail first). So port 3000 stays closed before
  login — same prerequisite as LLBot, different mechanism. Pre-writing the file works; after login the
  adapters register from it. Verified pre-login with the repo's own probe:
  `gateway-dialect.mjs --url http://127.0.0.1:3000` → `ECONNREFUSED`, as expected.
- Config written for the relay: HTTP server `127.0.0.1:3000` plus an HTTP client posting to
  `127.0.0.1:3200/onebot`, both keyed with the shared `ONEBOT_TOKEN`. ⚠ Whether NapCat's HTTP client
  signs events (`X-Signature`) or sends a bearer header was **not verified** — no login, no events.
  The relay accepts both channels, so either shape should pass; confirm on the first real event.
- The `NapCat.Shell.zip` sitting next to the distribution is corrupt (`unzip`: end-of-central-directory
  not found). Not a fallback, just a dead file.
- The local `relay.config.json` had `envFile` pointing at another user's home and placeholder
  `allowFrom` ids. Fixed to the real env path and an empty allowlist; the relay starts, listens on 3200,
  and ignores everything until real ids are added from its log.
- The relay's configured model endpoint (`127.0.0.1:8080`) is **down**: the local engine behind it was
  removed from the DSH profile earlier and nothing else listens there. The relay says so itself
  (`model probe failed`). A real conversation needs a working OpenAI-compatible endpoint first; the
  Qwen Go membership has no API channel (established earlier, not re-litigated here).

## Bilibili login state, re-checked 2026-12-19

- The cookie JSON pasted in chat carried device fingerprints and a `bili_ticket` but **no `SESSDATA`**:
  `x/web-interface/nav` answered `code -101, isLogin false`. Anonymous, as expected.
- A cookie file stored on this machine from an earlier session still holds a working `SESSDATA`:
  `nav` → `code 0, isLogin true` (read-only check, account details not recorded here). So the Bilibili line
  is not blocked on a fresh cookie — but no automated browsing was started; that is a separate decision.
