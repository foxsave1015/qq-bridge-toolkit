# Roadmap

## Now

v1.8.4 ships, and this plugin is not what changed: the relay's outbound mapping had been dropping the
`[face: …]` directive, and the capability note promised directives the active adapter would refuse. The
bridge bundle, its manifest and its peers are untouched at 1.2.3.

Before that, v1.8.3. The 1.8.x tail was all the same kind of thing — fixes for what the mocks
could not see. peerDependencies had rotted past the host that actually loads here;
count-checks was auditing the total test count but not the assertion figure quality.md
quotes; and the relay learned Anthropic's Messages wire so it can ride DeepSeek's
account channel, where a plain Bearer key answers 401.

What is left below did not move. Steps 2 and 4 still need the one thing no mock can
fake: one real QQ message that comes back with a real reply. The plumbing is staged on
this machine — a NapCat shell and a SnowLuma runtime, both inspected 2026-12-18 — and
the gateway side already reads a shared webhook token. The account and live risk
control are the half nobody has proven yet.

## Next, in order

1. ~~**Error-reason reply.**~~ Done in 1.7.3 — turn/end with a non-completed
   reason and no outbound text sends one short line; harness group 10 pins it.
2. **One live turn, end to end.** The mock harness replays scripted events, so it
   proves reactions, not liveness (UPSTREAM §2). The smoke checklist should grow one
   item: one real message that comes back with a real reply. The gateway side is
   already staged on this machine — a NapCat shell tree and a SnowLuma v2.1.1 runtime
   with its local API catalog, both inspected 2026-12-18. This bridge needs only
   their OneBot HTTP server plus one shared webhook token, which is exactly what
   `tokenEnv` already does; no auth token is taken from anything. What remains
   unproven is the QQ account itself and live risk control, not the plumbing.
3. ~~**Preset sanity at startup.**~~ Done in 1.7.3 as far as the plugin interface
   allows — unset `agentPreset` warns and names `standard` (UPSTREAM §4). Validating
   a *wrong* name needs a host preset-list API this plugin cannot reach; the live
   smoke test is the remaining half.
4. **Durable chat→session map.** Still the in-memory v1 limit called out in the
   README. Waiting on step 2 to prove the live path before adding a storage table.

## Not doing

- Official-protocol fantasies. There is no sanctioned way to do this; the README
  says so and the account risk stays with whoever runs the bridge.
- Mode switchers, role injection, slang learning, voice — that is the sibling
  project's scope, not this plugin's (see the last section of UPSTREAM).
- Marketing pushes, bot-net stars, cross-repo self-linking spam. Stars here should
  come from the README being honest and the bridge being the only Host-plugin-shaped
  option.
