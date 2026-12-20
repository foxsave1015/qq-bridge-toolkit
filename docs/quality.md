# How this project measures its own quality

A check count is not a quality claim. `1000+ checks passing` means nothing if the checks assert that a
value exists. This file records what we actually measure, including the parts that came out badly.

## Three measurements, all runnable

```sh
node scripts/audit-assertions.mjs    # how many assertions could not fail for the reason they claim
node scripts/mutation-test.mjs       # break the source; the suite must go red
npm test                             # every suite
node scripts/demo.mjs --mock         # the pipeline end to end, no model, no gateway
node scripts/check-sign-token.mjs    # does a signing-service Auth Token actually work?
```

### 1. Assertion-strength audit

Heuristic scan of every `check()` call for forms that cannot fail meaningfully (`check(x, true)`,
exists-only comparisons, `length > 0` as the whole claim). Current result on 1069 parsed checks: **0
flagged**. Treat that as the floor, not the ceiling — the script admits in its own output that it is a
heuristic, and it found one such bug in this repository's history (a literal `check('…', true)` that
passed unconditionally, since removed).

### 2. Mutation testing — the one that matters

Semantic changes are applied to a scratch copy of the tree (guards removed, clamps dropped, comparisons
flipped, off-by-one introduced), and each mutant must be caught by the relevant suite.

Latest run: **53 mutants applied, 53 killed, 0 survived (100% kill rate), 0 patterns stale.**

The first measurement of this number was **38%**. The gap was real and it was damning:

- `X-Signature` verification replaced by `given.length > 5` — **the end-to-end suite stayed green.** The
  forged-signature assertion existed only as a unit call against `verifyWebhook`; the HTTP path never
  exercised a wrong-but-well-formed signature. Fixed with three end-to-end cases.
- The fail-closed `503` when no token is configured — green. Now covered.
- Bypassing the rate limiter entirely — green. Now covered, including a counter assertion.
- Removing the owner permission gate on commands — green. Now covered for `/allow`, `/ignore`, `/who`,
  `/level`, `/logs`, `/model`.
- Allowing a pairing code to be replayed — green. Now covered.

The survivor from the previous run, and why it is gone:

1. `telegram.mjs`: dropping `if (!given) return false` survived because a guard immediately above also
   rejects a missing secret — an *equivalent* mutant, one that changes no observable behaviour no matter
   how the suite is written. The old note here said each layer still owed its own test; that framing was
   wrong. You cannot kill an equivalent mutant, so the mutant was replaced with the flip that actually
   matters: a missing secret header returning `true`. `missing header rejected` kills it. Kill rate 100%
   is honest only because the equivalent mutant was deleted rather than papered over — worth remembering
   the difference between a hole in the suite and a hole in the mutant list.

A second lesson worth keeping on the record: an earlier assertion read
`/already used|no such code/`. Accepting either outcome let the suite stay green after the single-use guard
was deleted, and it hid a second defect — the handler removed the code from the map, so the `usedBy` branch
was unreachable dead code. Fixing the behaviour (keep the record until it expires, so an owner can see who
admitted whom) made the mutant killable and the assertion exact.

One more measurement bug of the same family, found by CI disagreeing with my laptop: two mutation patterns
contained a newline, and on Windows the working tree is CRLF (`core.autocrlf=true`) while the repository and
CI checkouts are LF. Those two patterns matched on CI and not locally, so the same commit reported 35 mutants
here and 37 there, and the documented-totals step failed on CI while passing on my machine. The matcher now
normalises line endings before comparing and restores the file's own ending when writing, and the counts were
verified equal from an independent LF clone.

The lesson generalises: a checker whose result depends on the checkout's line endings is not a checker, and a
green local run is not evidence about CI.

A mutation table is a test asset and drifts from the code it attacks: three of its patterns had silently
gone stale, which inflates the kill rate by shrinking the denominator. The script now reports stale patterns
separately so that cannot be missed.

## Bugs this process found in code I had already called done

Recorded because "it passed CI" was the claim being made at the time:

- Two identity keys for one chat: `makeInbound` stamped `onebot11:private:<id>` while the relay used
  `private:<id>`, so history files, allowlist and rate buckets silently disagreed.
- The missed-chatter context was re-read from a buffer the wake decision had already drained, so it was
  always empty.
- `createDebouncer.flush()` cleared the batch without calling the callback: enabling `/debounce` dropped
  messages outright.
- Two harness assertions raced a fixed `setTimeout(120)` against the mock gateway's first localhost
  connection. Clean on a warm machine, red in CI.
- `loadPersonas` threw when a config omitted `personaDir`, so opting out of personas made the relay
  unstartable.
- A test referenced `sentBeforeSection17End`, a variable that was never declared — written from memory
  instead of checked.
- `memory.mjs` contained two literal NUL bytes, which made the file unreadable to standard tooling.

## What is still not proven

- One real QQ round trip has happened (2026-12-20): a logged-in account on a locally installed gateway,
  through the relay, out to DeepSeek's account channel and back, 796 ms measured. One trip is not a
  soak test — nothing here claims long-run stability on a real account. The signing-service route
  (LuckyLilliaBot's Auth Token) is still unwalked, and the offline suites still run against a mock
  gateway and a scripted model server.
- The Telegram adapter has never spoken to the real Bot API.
- Vision, TTS and ASR are provider abstractions tested against injected fetches; no provider has been
  called for real, and QQ voice in particular needs silk transcoding that is not implemented.
