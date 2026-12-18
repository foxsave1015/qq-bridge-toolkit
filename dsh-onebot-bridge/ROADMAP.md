# Roadmap

## Now

v1.7.2 is tagged and released. This branch (`docs/upstream-notes`) adds
`docs/UPSTREAM.md` — real failure modes borrowed from the sibling Chinese
qq-bridge project, cited to its own adaptation notes — plus this file. Nothing
here changes code.

## Next, in order

1. **Error-reason reply.** A turn that ends `reason: error` is currently silent to
   the QQ user (see UPSTREAM §1). Small patch to the `turn/end` handler: when the
   reason is an error and no `assistant/message` arrived, send one short line. Needs
   a mock-harness case with an error reason — the harness has never exercised one.
2. **One live turn, end to end.** The mock harness replays scripted events, so it
   proves reactions, not liveness (UPSTREAM §2). The smoke checklist should grow one
   item: one real message that comes back with a real reply. The gateway side is
   already staged on this machine — a NapCat shell tree and a SnowLuma v2.1.1 runtime
   with its local API catalog, both inspected 2026-12-18. This bridge needs only
   their OneBot HTTP server plus one shared webhook token, which is exactly what
   `tokenEnv` already does; no auth token is taken from anything. What remains
   unproven is the QQ account itself and live risk control, not the plumbing.
3. **Preset sanity at startup.** Warn (or refuse) when `agentPreset` names a preset
   that is not in the host's list (UPSTREAM §4), instead of silently accepting an
   empty slot that lands on `standard`.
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
