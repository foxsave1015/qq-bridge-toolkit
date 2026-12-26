# Roadmap

## Now

v1.8.4 shipped: the `[face: …]` directive had been vanishing between the parser and the wire, and the
capability note promised directives (a built-in face, a quote) on platforms whose adapter would drop them.
The note now describes the adapter actually in use, gated on the same `builtInFaces` / `quote` claims
`fitToCapabilities` enforces, and a new `tests/onebot11_test.mjs` asserts every part kind is either mapped
or refused by name.

Before that, v1.8.3, and the repository moved: it is no longer the root of its parent folder but a sibling of
`bilibili-toolkit` and `model-x-ray`, each with its own remote and CI. That move exposed the thing this
project kept pretending wasn't happening — a stale untracked copy of the Bilibili bundle sitting inside
this tree, linked by the Harness profile, so a session loaded skills several releases behind while nothing
in the repository said so. The copy is gone and the profile links the real checkout.

The 1.8.x tail is one theme: fixes for what the mocks cannot see. peerDependencies rotted past the host
that actually loads here; `count-checks` audited the total but not the assertion figure `docs/quality.md`
quotes; the relay learned Anthropic's Messages wire so it can ride DeepSeek's account channel, where a
plain Bearer key answers 401; and a face segment that the parser accepted and the adapter threw away sat
unnoticed until a suite was written specifically to catch it.

One consequence is stated rather than hidden: `@local/dsh-onebot-bridge` at 1.2.3 declares
`dsh-brand`/`dsh-llm` `0.3.0-rc.4` and cordis `~4.2.1`, and a host at `0.2.2-rc.5` with cordis `4.1.0`
refuses to mount it. That refusal is correct — the commit that widened the declaration recorded that the
older host logs plugin exceptions — so on such a machine the **relay** path is the supported one, and the
bridge stays unmounted until the host catches up. Loosening the manifest to make a badge go green would
be a lie with a stack trace behind it.

## Next, in order

1. **One live turn, end to end.** Still the only real gap, and still gated on one external thing: a
   signing-service Auth Token for a personal QQ login. Everything up to that line has been executed and
   measured (1136 offline checks across 17 suites). A NapCat shell and a SnowLuma v2.1.1 runtime are staged
   on the operator's machine; the plumbing needs only their OneBot HTTP server plus one shared webhook
   token, which is exactly what `tokenEnv` already does. What remains unproven is the account and live
   risk control, not the code. `scripts/check-sign-token.mjs` tells you whether a token you obtained works.
2. **Durable chat→session map.** The in-memory map is a v1 limit called out in the README. Waiting on step
   1 deliberately: adding a storage table before anyone has watched a real conversation survive a restart
   means guessing the wrong schema.
3. **Verify the official-bot route against a real Satori server.** The adapter is wired, answers 501 with a
   reason where an HTTP inbound path cannot exist, and has offline contract assertions. It has never spoken
   to a real Satori, so it is a documented-unverified route, not a supported one.
4. **Telegram against the real Bot API.** 181 offline assertions, long-poll implemented, never round-tripped.
   Same honesty rule as step 3.
5. **Host-side preset validation.** `agentPreset` warns on unset and names the default; validating a *wrong*
   name needs a host preset-list API the plugin cannot reach.

## Not doing

- Official-protocol fantasies for personal accounts. There is no sanctioned way; `DISCLAIMER.md` says so and
  the ban risk stays with whoever runs it.
- Anything that ignores a captcha or a risk-control code. Three gateways died in 2026 partly because the
  tooling around them got loud; this repository will not add to that.
- Mass posting, group-joning, friend-request automation, engagement farming. The wake policy, the limiter and
  the allowlist exist to keep a bot a guest; features that defeat them are refusals, not backlog.
- Mode switchers, persona injection frameworks, voice pipelines — sibling scope, not this one.
- Marketing pushes and star farming. If this grows, it should be because the status table is honest about
  what is unproven.
