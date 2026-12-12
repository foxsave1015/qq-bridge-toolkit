# Changelog

All notable changes to this repository. Dates are ISO 8601. The bridge follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and semantic versioning; the relay is versioned
alongside it because the two share one test suite.

## [1.2.1] - 2026-12-12

### Fixed
- **Message text was silently dropped against real gateways.** OneBot 11 puts text in
  `{type:"text",data:{text:"…"}}`, but both `dsh-onebot-bridge` and the relay read `part.text`, so every
  inbound message parsed to an empty string and was discarded with no error. Both now accept
  `data.text` and still tolerate the flat shape used by hand-written payloads.
- Relay errors now name the failing hop. `fetch failed` from `send_msg` previously looked identical to a
  dead model; the message says `send_msg <url> failed (model already answered)`.
- History files could not be found on Windows: chat keys contain `:`, and `private:111.json` is parsed by
  NTFS as an alternate data stream. Keys are sanitized to `_`.
- The empty/invalid JSON body branch was returning the same 400 as an over-size body; they are now
  distinct.

### Added
- Relay (`qq-bot/`): a DSH-free QQ path — webhook in, one OpenAI-compatible call out, `send_msg` back.
  It exists because Harness sessions carry a coding-agent system prompt that leaks into chat replies.
- `scripts/install-llbot.ps1` (download + digest verification), `scripts/set-ob11-token.mjs`
  (shared token wiring, value never printed), `scripts/qq-stack.ps1` (start/stop/status/logs).
- Tests: `.bridge-test/harness.mjs` to 43 checks (adds `X-Signature` webhook auth and the standard
  segment shape); `tests/relay_test.mjs` 14 checks against the real local model;
  `tests/relay_handshake.mjs` posts a genuinely signed OneBot 11 event.
- Repository scaffolding: README, LICENSE, CONTRIBUTING, this changelog, `.gitignore`,
  `qq-bot/relay.config.example.json`, and `docs/`.

### Changed
- Absolute machine paths removed from code and tests: everything derives from `import.meta.url`,
  `$PSScriptRoot`, `DSH_HOME`, `HOME`, or `NODE_BIN`.
- `dsh-onebot-bridge` inbound auth accepts `Authorization: Bearer <token>` **or**
  `X-Signature: sha1=<HMAC-SHA1 over the raw body>`, constant-time compared. Required because
  LuckyLilliaBot/LLOneBot report webhooks with the signature header and no Authorization header.
- Documentation moved to `docs/`; the running handover notes are `docs/handoff.md`.

## [1.2.0] - 2026-12-12

### Added
- Inbound webhook signature authentication (`X-Signature: sha1=`) as described above.

## [1.1.0] - 2026-12-11

### Added
- Bilibili toolkit 1.1.0: WBI-signed comment pagination and reply-thread reads, danmaku sampling,
  transcript support gated on `SESSDATA`.

## [1.0.0] - 2026-12-06

### Added
- `@local/dsh-code-toolkit` with the `repo-map` and `change-review` skills.
- `@local/dsh-onebot-bridge`: one Harness session per chat, fail-closed defaults
  (`tokenEnv` unset → 503, empty `allowFrom` → ignore everything, replies truncated).
