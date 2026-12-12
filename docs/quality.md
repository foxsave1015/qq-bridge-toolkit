# How this project measures its own quality

A check count is not a quality claim. `1000+ checks passing` means nothing if the checks assert that a
value exists. This file records what we actually measure, including the parts that came out badly.

## Three measurements, all runnable

```sh
node scripts/audit-assertions.mjs    # how many assertions could not fail for the reason they claim
node scripts/mutation-test.mjs       # break the source; the suite must go red
node tests/*.mjs                     # the suites themselves
```

### 1. Assertion-strength audit

Heuristic scan of every `check()` call for forms that cannot fail meaningfully (`check(x, true)`,
exists-only comparisons, `length > 0` as the whole claim). Current result on 905 parsed checks: **0
flagged**. Treat that as the floor, not the ceiling — the script admits in its own output that it is a
heuristic, and it found one such bug in this repository's history (a literal `check('…', true)` that
passed unconditionally, since removed).

### 2. Mutation testing — the one that matters

Semantic changes are applied to a scratch copy of the tree (guards removed, clamps dropped, comparisons
flipped, off-by-one introduced), and each mutant must be caught by the relevant suite.

Latest run: **20 mutants applied, 18 killed, 2 survived (90% kill rate), 3 patterns stale.**

The first measurement of this number was **38%**. The gap was real and it was damning:

- `X-Signature` verification replaced by `given.length > 5` — **the end-to-end suite stayed green.** The
  forged-signature assertion existed only as a unit call against `verifyWebhook`; the HTTP path never
  exercised a wrong-but-well-formed signature. Fixed with three end-to-end cases.
- The fail-closed `503` when no token is configured — green. Now covered.
- Bypassing the rate limiter entirely — green. Now covered, including a counter assertion.
- Removing the owner permission gate on commands — green. Now covered for `/allow`, `/ignore`, `/who`,
  `/level`, `/logs`, `/model`.
- Allowing a pairing code to be replayed — green. Now covered.

The two surviving mutants, stated plainly rather than hidden:

1. `telegram.mjs`: dropping `if (!given) return false` survives, because a second guard immediately below
   also rejects. That is defence in depth working as designed, but it means one of the two layers is not
   independently pinned by a test.
2. `routes.mjs`: removing the `MAX_CANDIDATES` ceiling survives. The candidate list is short in every
   fixture, so no test reaches the bound. A fixture with a deep fallback chain is owed.

`3 stale patterns` is itself a signal: the mutation table drifts from the code it attacks. It is a test
asset and needs the same maintenance as the tests.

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

- No real QQ round trip has ever happened: personal-QQ login through every currently shipped gateway
  requires a signing-service Auth Token, which is an external account. Everything above is verified
  against a mock gateway and a scripted model server.
- The Telegram adapter has never spoken to the real Bot API.
- Vision, TTS and ASR are provider abstractions tested against injected fetches; no provider has been
  called for real, and QQ voice in particular needs silk transcoding that is not implemented.
