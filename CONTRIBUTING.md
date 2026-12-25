# Contributing

## Before you change anything

Read `docs/handoff.md` (this machine's operation log) and `docs/findings.md` (portable evidence). It records what has been measured on real hardware, with ✅ for "ran it myself"
and ⚠ for "assumed". Do not re-derive the ✅ items; do not present a ⚠ item as fact.

## Repository layout is load-bearing

`dsh-onebot-bridge/` and `dsh-code-toolkit/` are installed into the Harness profile as `link:`
dependencies pinned to these exact paths (see `dsh.profile.dependencies` in
`~/.dsh/profiles/<profile>/package.json`). Renaming or moving one of them breaks the installed profile
until the profile is re-linked and Harness is restarted. Ask before moving them.

The Bilibili bundle used to sit here as `dsh-bilibili-toolkit/`, an untracked copy pinned to an old
version while the real work happened in its own repository. It is gone: the profile now links
`dsh-bilibili-toolkit` at the sibling checkout (`../bilibili-toolkit`), which is the same tree GitHub
serves. Do not reintroduce a copy here — two trees at different versions is how the profile ended up
loading skills four releases behind in the first place.

## Verification is expected, not optional

```
node .bridge-test/harness.mjs      # bridge: transport, auth, allowlist, session mapping, shapes
node tests/relay_test.mjs          # relay: same guards, plus a real round trip against a local model
node tests/relay_handshake.mjs     # a genuinely signed OneBot 11 event, built the way the gateway builds it
python tests/bundle_check.py dsh-onebot-bridge
```

Every one of these is offline-safe: the harnesses use mock gateways, and the relay test needs only a
local OpenAI-compatible endpoint. A change that is not covered by a check is a change that has to say so
in the PR text.

## Style

- Match the file you are editing. The bridge and relay use two-space ESM without semicolons, JSDoc on
  exports, and comments that explain *why* a guard exists rather than what the line does.
- No secrets on the command line or in committed files. Tokens come from `ONEBOT_TOKEN` or
  `$DSH_HOME/.env`; scripts print masked confirmation only.
- No absolute machine paths, drive letters, usernames, or GPU model numbers in code or tests. Derive
  paths from `import.meta.url`, `$PSScriptRoot`, `DSH_HOME`, `HOME`, or `NODE_BIN`.
- Fail closed by default. A new network surface must refuse everything until configured.
- English for code, comments, commit messages, and README. Chinese is fine for `docs/handoff.md`, which
  is a working log for the operator of this machine.

## Commits

`fix: onebot11 data.text segments were dropped`, not `update`. Say what changed and why in the body when
the reason is not obvious from the diff.

## Third-party binaries

Do not commit them, and do not vendor them. `scripts/install-llbot.ps1` downloads them on demand and
refuses to extract unless the local SHA-256 matches the digest GitHub reports for that asset. That check
proves the bytes match what GitHub serves — not that the author signed them, which this project cannot
establish. Say so when you add a new download path.
