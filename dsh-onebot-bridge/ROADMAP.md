# Roadmap

## Now

v1.7.3 ships the error-reason reply and the unset-preset warning (steps 1 and 3
below, done 2026-12-19). `docs/UPSTREAM.md` narrates both fixes where the failure
modes are described.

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
