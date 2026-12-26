# Changelog

All notable changes to this repository. Dates are ISO 8601. The bridge follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and semantic versioning; the relay is versioned
alongside it because the two share one test suite.

## [Unreleased]

### Changed
- `docs/handoff.md` no longer carries machine-specific absolute paths: this repository is public, and that file
  has always been tracked in it, username and drive letters included. Paths are now placeholders (`<repo>`,
  `<root>`, `<toolchain>`, `~`) with a legend at the top of the file. Ports are left alone on purpose — they all
  bind `127.0.0.1`, and they are part of what the measurement records actually say.
- The checkout moved. This repository now sits in its own subdirectory of a plain workspace folder that holds
  three sibling repositories side by side; the two profile `link:` paths and the bridge's `workspacePath` were
  re-pointed to match. Verified after the move rather than assumed: every offline suite, the bridge harness, and
  `count-checks.mjs` still agreeing with every quoted total.

### Removed
- `dsh-bilibili-toolkit/` — an untracked copy pinned at 1.2.0 while the real bundle was already advancing in its
  own repository, which is how a Harness profile ended up loading skills releases behind without anyone noticing.
  The profile links the real checkout now. `.gitignore` stops hiding that directory name on purpose: a stale copy
  dropped back in should show up in `git status`, not be quietly ignored.
- `dsh-bilibili-toolkit` from `workspaces` in the root `package.json`. npm did not fail on the missing
  directory — `npm install --dry-run` just skipped it — so the entry survived as a claim that the package lives
  in this repository when it does not.

## [1.8.4] - 2026-12-26

### Fixed
- **`[face: <id>]` no longer disappears on the way out.** `outbound.mjs` parsed the directive, the capability
  note promised it to the model, and `toSegments()` had no `case 'face'` — so `default: break` dropped the
  segment in silence and the reply went out without the face. The mapping is now there, and a face id must be
  a non-negative integer: sending `NaN` is how a segment reaches the gateway as nothing.
- **A `file` part with no explicit name now carries the path's basename.** The gateway shows the receiver a
  file label; dropping the label meant a bare path on the wire (`outbound.mjs` already derives the name at
  parse time, so the adapter was the last place still losing it).
- **An unmapped part kind is reported, not swallowed.** Every `default: break` in the outbound mapping became
  a refusal with the kind named, so a vocabulary gap shows up in the log instead of as a missing segment.
- `tests/relay_test.mjs` gained the round trip that was missing (a face directive through webhook → policy →
  adapter → fake gateway), and the assertions that follow it were re-indexed for the extra turn.

### Added
- **`builtInFaces` is a declared capability, and the capability note now describes the platform in use.**
  `core/bus.mjs` documents the key, `fitToCapabilities` refuses a `face` part on any adapter that does not
  claim it, and `formatCapabilityNote` only lists `[face: …]` / `[reply]` when the active adapter can carry
  them. Satori and Telegram declare `false` — no field on either surface renders a QQ face — so the model is
  no longer offered a directive the wire will drop. `qq-bot/qq_relay.mjs` builds the note from
  `activeAdapter.capabilities` rather than from the OneBot 11 ideal.
- **`tests/onebot11_test.mjs`** (22 checks): declared capabilities, every part kind the core speaks either
  mapped or refused by name, and the non-integer face ids that must produce nothing at all. Wired into
  `npm test` and CI; `count-checks.mjs` now measures 17 suites.

### Changed
- Docs now quote a measured 1136 checks across 17 suites (outbound 39, relay 144, telegram 182), and
  `docs/quality.md` the audited 1083 parsed checks — all re-run, none carried over from the 1.8.3 numbers.

## [1.8.3] - 2026-12-20

### Added
- **The relay speaks DeepSeek's account channel.** `llm.api: "anthropic"` switches the wire protocol to
  Anthropic Messages (`/messages`, system prompt hoisted to a top-level field, consecutive same-role turns
  merged, thinking blocks kept out of the reply). The account grant rides in `x-dsh-auth-token` — a Bearer
  key against that host answers 401, measured. `deepseek-flash` is a thinking model: a 20-token budget came
  back all-thinking and empty, 500 came back with text, so the example config gives it room. The `/models`
  catalogue probe is skipped on this route (`verified: "skipped-anthropic"`), because the listing endpoint
  does not accept the account token either.
- **`tests/llm_test.mjs`**: both wire shapes asserted against a local fake that records what it was sent —
  headers, system extraction, role merge, thinking exclusion, empty-answer fail-closed, 401 no-retry with
  the token kept out of the error, 429 retry on both protocols, timeout no-retry, key resolution. Wired
  into `npm test` and CI.
- Env-file variables are seeded into the environment at start-up (the real environment always wins, first
  file wins), so `DEEPSEEK_ACCOUNT_TOKEN` can live next to `ONEBOT_TOKEN` in `.env`.

### Fixed
- `resolveApiKey(config)` in the model probe read the wrong object; it is `resolveApiKey(config.llm)` now.
- `watch_test.mjs` inherited the live config's protocol and drifted when the machine switched to the
  anthropic route; the test pins `api: 'openai'` so it stays about watching, not about the wire.
- The mutation table grew from 42 to 53 patterns: thinking-leak, empty-answer, account header, role merge,
  system hoist, 429 retry, timeout branch, env precedence, probe skip, and the two env-loader guards. All
  killed.

## [1.8.2] - 2026-12-20

### Fixed
- **count-checks now holds the assertion-audit numbers too.** `docs/quality.md` quoted "905 parsed
  checks" while the audit actually parses 1048 — a reviewer's run caught the gap. The existing CLAIM
  pattern could not see it: the word "parsed" sits between the number and the noun. The script now runs
  `audit-assertions.mjs` and compares the doc's "Current result on N parsed checks: **M flagged**" line
  against the live output, the same way it already checks the mutation kill rate. quality.md updated to
  1048 / 0, measured.

## [1.8.1] - 2026-12-19

### Fixed
- **The plugin manifest now names the host it was actually run against.** `dsh-onebot-bridge` goes to 1.2.3
  and its peerDependencies move to `0.3.0-rc.4` (`@deepseek-ai/dsh-brand`, `@deepseek-ai/dsh-llm`) and
  `~4.2.1` (`@deepseek-ai/cordis`) — the versions installed on the machine this bridge is developed on.
  Against them the plugin loads clean; against the old 0.2.2-era prereleases the host logged plugin
  exceptions on startup. No runtime code changed; the declaration had simply rotted past the host.
- **`build-release.mjs` now collects files from the git index instead of walking the directory.** The
  maintainer tree has accumulated operational directories (`_ops`, `_diag`, scratch clones of the sibling
  repos) that are deliberately untracked. Walking picked them up and the full package ballooned to 1598
  files / 77 MB, which the size assertions correctly refused to ship — the guard worked, the collector
  was wrong. CI's checkout never sees those directories, so only local releases were affected. Falls back
  to walking when git is unavailable.

## [1.8.0] - 2026-12-19

### Added
- **`scripts/gateway-dialect.mjs`** names the OneBot 11 gateway you are pointed at - LuckyLilliaBot, NapCat,
  SnowLuma, Lagrange, or "unknown" - using only `get_status` and `get_version_info`, which answer while logged
  out. No account, no conversation touched. The vendor markers are quoted from distributions on this machine
  with file and line, because a table written from memory gets them wrong: LLBot still reports `app_name:
  "LLOneBot"` (legacy name, `chunk-ZRXPNJWJ.js:2321`) and NapCat reports `"NapCat.Onebot"`, not `"NapCat"`.
- **`docs/gateways.md`**: what each route costs - signing service, inbound auth form, account risk - and what
  has and has not been verified from this repository. It also answers the question people keep asking: why
  older setups needed no token. Those gateways borrowed the official client's signing; the successors that
  reimplemented the protocol had to buy it, and that is what the Auth Token is.
- `tests/gateway_test.mjs` (25 checks) drives the probe against mock gateways; four mutants attack the new
  code and all four are killed. Kill rate 98% (40 of 41).
- `scripts/count-checks.mjs` now fails when a suite is measured locally but **not run by CI**.

### Fixed
- The new guard paid for itself immediately: `tests/env_location_test.mjs` (added in #20) and
  `tests/watch_test.mjs` were never executed by any CI step. Both are wired now, and the measured totals move
  from 14 suites / 1061 checks to 15 suites / 1086 checks - the honest number the documents had been
  understating.
- `scripts/mutation-test.mjs` copied only `qq-bot`, `tests` and `.bridge-test` into its scratch tree, so a
  mutant aimed at `scripts/` threw `ENOENT`, the summary line never printed, and count-checks reported
  "NaN applied, NaN killed (0%)". A checker printing a meaningless figure is worse than one that fails loudly:
  `scripts` is copied now, and a missing summary line is a stated failure.
- README had a sentence fragment spliced into the middle of another sentence ("...fails if a document
  overstates repository, [bilibili-toolkit]..."), residue of an automated edit nobody re-read. Rewritten.
- The zh-CN tree still listed `dsh-bilibili-toolkit/` as part of this repository; that directory left at the
  split and is not packaged.

## [1.7.3] - 2026-12-19

### Fixed
- **A dead turn is no longer silent.** When a session's turn ends with any reason
  other than `completed` and nothing was sent to the chat meanwhile, the bridge now
  replies with one short line naming the reason (UPSTREAM §1, the sibling project's
  P0). Before this, a prompt that threw at assembly time looked exactly like a bot
  that ignored you.

### Added
- Startup warns when `agentPreset` is unset, because an empty slot lands on the
  host default `standard` — full local tools — which is the wrong shape for a bot
  answering strangers (UPSTREAM §4). The bridge cannot enumerate the host's
  presets, so it says the quiet part loudly instead of pretending to validate.
- Harness groups 10 and 11: error turn speaks, completed-quiet turn stays silent,
  the answered flag resets, answered turns get no false alarm, unset preset warns.
  Suite goes 48 → 56 checks; repository total moves 1053 → 1061 across 14 suites.

## [1.7.2] - 2026-12-13

### Changed
- **Token lookup stopped assuming the DSH framework.** The relay, the simulator, the handshake test and
  `scripts/set-ob11-token.mjs` now share one candidate list: `QQ_TOOLKIT_ENV`, then `relay.config.json`'s
  `envFile`, then `qq-bot/.env`, `~/.env`, and `~/.dsh/.env` last. A machine with no `.dsh` directory can
  start the relay without touching a single path, which is what "standalone relay" always claimed but never
  delivered.

### Added
- `tests/env_location_test.mjs` — 9 checks pinning candidate order, explicit-pin priority, and that a
  missing file is skipped rather than fatal. Suite total moves to 1053 across 14.

## [1.7.1] - 2026-12-13

### Fixed
- **`npm test` on a clean clone died at the last suite.** `.bridge-test/index.js` imports
  `@deepseek-ai/dsh-brand` and `@deepseek-ai/dsh-llm`; the stubs that satisfy those imports lived under
  `.bridge-test/node_modules`, which is gitignored, and only a heredoc in the CI workflow created them. So a
  fresh checkout printed 961 green assertions and then exited with `ERR_MODULE_NOT_FOUND`: CI was green while
  the entry point the README tells you to run was broken.
- The harness header comment claimed "the two DSH imports stubbed to their documented contract" in a file that
  contained no stubs. The stubs are now in the harness, written before the plugin is imported, so the claim and
  the code agree.

### Added
- CI proves the fix instead of implementing it: it deletes `.bridge-test/node_modules` and then runs the
  harness, which has to materialize its own stubs.
- `scripts/count-checks.mjs --remote` compares the **repository description** (About) against the measured
  totals, in digits and in words, and CI runs it. The About text here said "1021 offline checks" for several
  releases after that number stopped being true, and no checker could see it: every other check in this
  repository reads files inside the tree, and the description is not a file in the tree.

### Tests
- 1044 checks across 13 suites, plus a harness assertion that the stubs exist after `ensureStubs()`.
- Mutation kill rate 97% (36 of 37); 1 survivor, the equivalent Telegram guard
  mutant named in `docs/quality.md`.

## [1.7.0] - 2026-12-13

### Fixed
- **`scripts/mutation-test.mjs` was line-ending dependent.** Two mutant patterns contained a newline; on
  Windows the working tree is CRLF (`core.autocrlf=true`) and on CI it is LF, so the same commit measured
  35 mutants locally and 37 on CI, and the documented-totals step failed on CI while passing here. Matching is
  now EOL-agnostic and the file's original ending is preserved on write; the counts were confirmed identical
  from an independent LF clone.
- **One relay assertion depended on the Node version.** It called `startStream()` on a Satori adapter that
  took `globalThis.WebSocket`, which Node 20 does not provide. The throw cancelled the 15 assertions that
  followed it, so Node 20 measured 1019 checks for this commit while 22/24 measured 1034. The WebSocket is now
  injected as a fake, which also lets the test prove something it previously did not: a frame pushed over the
  socket reaches the model pipeline. Counts are identical with and without a global `WebSocket`.
- **CI step order.** The documented-totals step ran before the relay suite, so a broken suite surfaced as a
  mismatched number three steps later instead of as the suite failing. It now runs last.



### Added
- **`config.platform` now selects the adapter.** Until this it was read by nothing: the relay always built a
  OneBot 11 adapter unless a caller injected one, so `platform: satori` in the config silently kept speaking
  OneBot.
  Valid names are `onebot11`, `satori`, `telegram`; anything else is a start-up error that lists them.
- **Inbound transports other than HTTP work.** The pipeline behind the webhook was extracted into
  `route(event)`, exposed as `relay.ingest(event)`, and `startStream()` drives adapters that push
  (Satori WebSocket) or poll once per call (Telegram `getUpdates`, looped with backoff and a `stop()`).
  One pipeline, so wake policy, allowlist, limiter and debouncer cannot differ per platform.
- A webhook POST against a pushing transport answers **501 with an explanation** instead of 401 "bad token":
  the old answer sent people hunting for a token mismatch that did not exist.
- **`relay.config.example.json` is complete and pinned by a test.** It had drifted to about a third of the
  real option surface: platform, memory, schedule, vision, speech, watch, modelProbe, rateLimit and the wake
  knobs were all absent, so an operator reading the only shipped sample could not discover those features.
  A new check asserts both directions: no example key the code ignores, and no non-path option missing from
  the sample.

### Fixed
- The Telegram adapter factory used parameter names that do not exist (`tokenEnv` instead of `botTokenEnv`),
  which would have produced an adapter with no credentials. Caught by reading the adapter's real signature
  instead of writing the factory from memory.
- A test asserted that `mediaRoots` should be absent from the sample config. It is present as an empty array
  on purpose - empty means "no media allowed" - so the assertion was wrong and has been replaced with one
  that states the actual intent.

### Tests
- 1034 checks across 13 suites (was 1005); `tests/relay_test.mjs` alone is now 133.
- Five mutants for the new transport code — pipeline not fed from HTTP, subscribe branch dead, poll branch
  dead, platform key ignored, 501 downgraded to 401 — all killed. Mutation kill rate 97% (34 of
  35); the single survivor remains the equivalent mutant in the Telegram secret guard, named in
  `docs/quality.md`.

## [1.6.0] - 2026-12-13

### Added
- **Vision and ASR are now on the reply path.** `vision.enabled` captions inbound images; `speech.enabled`
  transcribes inbound voice messages. Both land in the prompt as **user content** (`[image: …]`,
  `[voice transcript: …]`), never as system instructions, so the model can tell what it was told from what
  the platform claims it saw.
- Vision gets its own endpoint (`vision.baseURL` / `vision.model`) and falls back to the chat endpoint only
  when unset. That is not decoration: measured with `model-x-ray`, the local chat engine rejects multimodal
  content arrays outright, so a single-host vision setup fails at the transport level.
- A misconfigured or down provider degrades instead of failing: the caption is missing, a warning is logged
  with the reason, and the conversation continues. Three cases are pinned - provider unreachable, provider
  enabled but unconfigured, and the feature switched off entirely with a voice message still arriving.

### Fixed
- The README row I had written an hour earlier claimed vision/TTS/ASR were "called by the relay" when they
  were imported by nothing. It now says what is true, and the two states (wired / not wired) are separate
  rows so the same sentence cannot quietly become false again.

### Tests
- 1005 checks across 13 suites (was 986).
- Four mutants for the new wiring (images never captioned, captions computed then dropped from the prompt,
  ASR invoked with no provider, catalogue check bypassed): all killed. One mutant survives - dropping the
  `asrConfigured()` guard in `speech.transcribe`'s caller changes no observable behaviour, because the callee
  answers "not configured" anyway. It is an equivalent mutant behind a deliberate second layer, named here
  rather than deleted from the table.
- Mutation kill rate 97% (31 of 32); `docs/quality.md` carries the same numbers, and
  `npm run test:counts` fails the build when a document disagrees with a measurement.

## [1.5.0] - 2026-12-13

### Added
- **The relay verifies its own model name at start-up.** `probeModel()` reads `GET <baseURL>/models` and
  reports `listed` / `missing` / `unknown`, quoting the ids the endpoint does offer. Controlled by
  `modelProbe` (default on; set false for hosts without a catalogue).
  This came out of measuring the local inference engine with `model-x-ray`: a request for
  `definitely-not-a-model` returned HTTP 200 with a plausible answer. A typo in `llm.model` therefore never
  fails, it silently changes which model answers your chats.
- `stats().modelVerified` exposes the state through `/status`.
- A Related projects section linking the sibling repositories.

### Fixed
- The inference mock in the test harness had no `/models` route and parsed a body on GET, throwing inside the
  handler and hanging the probe. A fixture gap: it would have hidden the new feature from every test written
  against it.

### Tests
- 986 checks across 13 suites (was 980).
- Three mutants attached to the new guard - catalogue ignored, opt-out ignored, `missing` downgraded to
  `unknown` - all killed. Mutation kill rate 97% (28 of 29); the survivor is still the equivalent mutant in
  the Telegram adapter, named in `docs/quality.md`.

## [1.4.0] - 2026-12-12

### Added
- **Long-term memory is wired into the relay.** `memory.enabled` recalls facts for the current chat and
  injects them as a labelled system block before the model call, notes which entries were used (so retention
  ranks by usefulness), and writes the inbound text back after a successful answer. Off by default: it
  persists chat text to disk, which is the operator's decision.
- **The scheduler is wired into the relay.** `schedule.enabled` starts a tick timer whose sends go through the
  active adapter, gated by `allowFrom` and by `capabilities.proactive`. The scheduler refuses an unlisted
  destination at creation, which is stricter than skipping it at send time.
- A `--watch` line for each proactive send, so a message the user never asked for is visible on the console.
- Graceful shutdown: SIGINT/SIGTERM stop the tick timer and close the server.
- Relay tests for both integrations: recall reaches the prompt, another chat's memory does not leak into it,
  the inbound text is stored, an interval task delivers to the right chat, an unlisted chat is rejected, and a
  broken store or a bad time zone disables the feature instead of preventing start-up.

### Fixed
- `memory` and `schedule` had 289 checks of their own and **no call site anywhere in the repository**: they
  were unreachable code that the feature table nonetheless implied was active. The table now states the truth
  and the code is wired.
- A latency assertion (`lastLatencyMs > 0`) was flaky by construction: an instant mock provider can answer
  inside the same millisecond. It passed when the suite ran directly and failed when spawned. The suite now
  makes the provider deliberately slow (120 ms) and asserts the measurement, verified over six direct and four
  spawned runs.
- Documented suite totals were wrong in three files (945/964/1021 against a measured 980) and the Chinese
  README still described the project's first-day totals. `scripts/count-checks.mjs` now re-runs everything and
  fails the build when a document overstates coverage.

## [1.3.0] - 2026-12-12

### Added
- **A second platform adapter** (`qq-bot/adapters/telegram.mjs`, 181 offline checks): webhook *and* long
  polling, capability-declared sending, markdown degraded to plain text, and a credential audit proving the
  bot token never reaches a log line, an error message, a query string or a request body. It has not been
  exercised against the real Bot API — the tests are contract evidence, not service evidence.
- **Long-term memory** (`core/memory.mjs`, 115 checks): JSONL store that survives a corrupt line, lexical
  recall with Chinese bigram matching, optional embeddings that degrade to lexical on failure, time and hit
  weighting, bounded eviction that spares pinned rows, cross-chat isolation off by default, and a
  credential-shape filter that refuses to store secrets.
- **Scheduler** (`core/schedule.mjs`, 174 checks): persistent jobs, quiet hours computed from an explicit
  timezone rather than the host clock, bounded catch-up so a restart cannot spam a chat, and a hard gate on
  `proactive` capability plus allowlisting.
- **Vision, TTS and ASR providers** (`core/vision.mjs`, `core/speech.mjs`, `core/media.mjs`; 73 + 67 checks):
  all opt-in, all silent when unconfigured, TTS restricted to model-authored text, and one content hash per
  sticker so the same image is never captioned twice.
- **Platform adapter layer** (`qq-bot/core/bus.mjs`): one normalized `Inbound` shape plus a capability list
  (`quote, mediaLocal, mediaUrl, editMessage, typingIndicator, proactive`) that is declared and enforced
  rather than assumed; `assertAdapter` and `fitToCapabilities` stop an adapter claiming a feature the
  gateway does not have. `qq-bot/adapters/onebot11.mjs` implements it, so the relay no longer knows what a
  `group_id` is.
- **Command registry** (`qq-bot/core/commands.mjs`): permissions (`anyone` / `allowlisted` / `owner`),
  priorities, aliases, and per-command failure isolation — a throwing handler costs one turn and returns a
  diagnostic reference instead of taking the pipeline down.
- **Log levels and diagnostic references** (`qq-bot/core/log.mjs`): `/level`, `/logs`, and a short `ref`
  attached to every failure, so "it said nothing" is greppable.
- **Burst merging, dedupe, rate limits and cooldowns** (`qq-bot/policy.mjs`): a group burst becomes one model
  call (never held past `debounceMaxMs`), replayed ids are dropped, repeated failures enter a bounded
  cooldown. An unparseable `/listen` argument now falls back to the default instead of silently closing the
  window.
- `docs/privacy.md`: the four places data can leave, with socket measurements taken on this machine and the
  commands to reproduce them.
- More outbound segment types on the relay: `[voice: …]` (record), `[video: …]`, `[file: …]` with the
  standard OneBot 11 fields, subject to the same media-root whitelist.
- Inbound media is no longer dropped: an image or voice message now enters the conversation as a plain
  description that states the relay does not read the content.
- `.env.example` documenting `ONEBOT_TOKEN` and provider key variables.
- Wake policy, ported from what the surrounding QQ bridges do (`qq-bot/policy.mjs`): the relay discovers its
  own QQ number through `get_login_info` and drops its own echoes (self-echo loops are the classic way a QQ
  bot takes itself down), ignores replayed `message_id`s for 60 s, requires an @ / nickname / open listen
  window before spending tokens in a group, optionally samples unaddressed chatter at `wakeProbability`, and
  keeps a bounded buffer of chatter it did not answer so the next real turn has the context it missed.
- Local commands (`qq-bot/commands.mjs`): `/help`, `/status`, `/who`, `/allow`, `/ignore`, `/pair`,
  `/listen`, `/forget`. One-time pairing codes let an owner admit a stranger; revoking a target invalidates
  codes minted for it; non-allowlisted chats can only reach `/help` and `/pair`.
- Long answers are split into several messages on sentence boundaries (`qq-bot/chunk.mjs`) instead of being
  truncated, so a long reply survives intact.
- Token and latency accounting per process, surfaced by `/status`.
- Offline test totals: bridge harness 44, segment parser 36, relay 47 — 127 Node checks, plus 129 Python
  checks for the Bilibili bundle.
- Bilibili bundle (1.2.0): 129 offline tests; classified exit codes (0/2/3/4/5/6/7/130, and 8 for posting);
  risk-control responses are never retried; error text reduced to host+path so a signed subtitle URL can no
  longer leak an `auth_key`; a structural fix to post-send verification, which looked for a top-level comment
  inside its own reply thread and therefore always reported NOT verified; `search --format json` now emits a
  single JSON document; new `user-videos` command, documented as high-risk-control and unverified on purpose.
- Packaging: `scripts/build-release.mjs` produces a lite and a full archive with SHA-256 sums and assertions
  that refuse to ship `vendor/`, `sessions/`, real configs, `local.ps1` or the machine-specific handoff log;
  GitHub Actions CI (ubuntu×windows, Node 20/22/24, all offline); `Dockerfile` and a compose example.
- Sticker library: a directory of images, optionally with `stickers.json` for names and tags; the
  available names are injected into the system prompt so the model knows what it may emit.
- `llm.apiKeyEnv` so hosted-provider keys stay out of config files, and a retry policy that handles
  429/5xx and connection failures but never retries a timeout.
- `scripts/probe-gateway-actions.mjs`: prints the gateway's real capability surface from its shipped
  tables and code.
- Tests that need no GPU: `tests/relay_test.mjs` runs against a scripted model server (26 checks),
  `tests/outbound_test.mjs` covers the segment parser and path confinement (26 checks).
- `.env.example` documenting `ONEBOT_TOKEN` and provider key variables.

### Documented as out of scope
- Posting QQ Zone dynamics. Measured, not assumed: scanning the installed gateway's 1052 js files finds
  zero protobuf definitions and zero helpers for `SQQzoneSvc.shuoshuo` / `publishmood`; those names only
  appear inside signature/risk cmd lists. There is nothing to "expose" — supporting it means implementing
  Qzone publishing in the gateway first, and that cannot be verified without a logged-in account.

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
