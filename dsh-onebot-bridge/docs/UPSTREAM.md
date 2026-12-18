# What the sibling bridge learned first

A note on provenance. There is another QQ bridge for the same host — the Chinese
`qq-bridge` project (v0.2.1-r1 targets host 0.2.1-rc.2). It takes the opposite
route: an external Node process that talks to the host over its API, with a full
console around it. This repo is a Host plugin instead. Different shape, same
underlying, same QQ accounts — and they shipped about a year of scar tissue before
this bridge existed. These are the lessons that transfer. Everything below is
summarized from their own adaptation notes (`docs/guides/DSH_021_ADAPTATION.md`,
dated 2026-10-22, and `RULES.md`); quotes are translations of their text.

## 1. A deleted prompt variable can silence the bot with no visible error

Their P0, found while adapting to 0.2.1: the host used to expose a `{{cwd}}`
variable to persona templates. In 0.2.1 only `provider` and `model` are registered,
and the template engine fails loud — unknown variables throw at assembly time,
they do not render as empty. Both of their QQ presets still had
`Your working directory is {{cwd}}.` in the persona suffix, so *every* turn ended
`reason: error` before the model ran. User-visible symptom: send a message, get
nothing, forever. The log line is one `error` event with the rest of the turn
empty, which is easy to miss when you are watching chat traffic.

Why this repo cares: `index.js` joins `assistant/message` text and sends it only
if non-empty, and `turn/end` clears the busy flag whatever the reason is. A turn
that ends in error produced exactly their symptom here too — the QQ user sees
silence, and the only trace is a swallowed event. Fixed now (1.7.3): `turn/end`
with a non-`completed` reason and no outbound text for that turn sends one short
sentence naming the reason, and the harness group 10 replays exactly that — error
turn speaks, quiet-but-completed turn stays silent, the flag resets per turn.

## 2. Static assertions do not prove a prompt is parseable

Their follow-up note is the better lesson. They had a verification script with 75
passing checks covering the wire protocol — endpoints, preset listing, session
create — and it still missed the `{{cwd}}` break, because nothing ever *ran a
turn*. They added the one check that should have been there from the start: create
a session, send one prompt, wait for `turn/end`, require `reason.kind ===
"completed"` and non-empty text. Their words: "只有真跑一回合才能证明它可解析" —
only actually running a turn proves the prompt parses.

This repo's harness (`../.bridge-test/harness.mjs`, 56 checks) had the same hole:
it stubs the two host imports and replays scripted events, so it proves the bridge
reacts correctly to events, not that a real session produces any. Group 10 closed
the *replay* half of that by feeding an error turn through; the live half still
needs a real one-message round trip against a running host. Same patch applies:
somewhere in the live smoke test, one message should make it to a real
`assistant/message`.

## 3. Globally-mounted tools leak into locked-down sessions

Their P1 in the same upgrade: the host started auto-mounting a
`working-directory` tool for every session. For a QQ-facing preset whose whole
security story is "no local tools at registration time", a tool appearing in the
session schema via the global layer breaks the invariant at registration, even
though their runtime whitelist still refuses the call. Defense they landed on: the
verification script asserts the *set* of tools in the session schema equals the
allowed list — any new one fails — instead of checking only for known-bad names.

This repo currently hands `agentPreset` through and trusts it. If the profile
default gains global tools in some future host release, the bridge has no view on
it. Worth an explicit preset check at startup, or at least a line in the README:
the security boundary is your preset's tool list, not this plugin.

## 4. Never fall back to "no preset"

Their rule (`RULES.md`): an unparseable or nonexistent preset name must not be
passed through as empty. An empty preset slot means the host applies `standard` —
full local tools — which for a bot answering strangers in group chats is the
exact opposite of the intent. Their code reads the preset list at startup, warns,
and falls back to a *named safe* preset. This bridge cannot read the host's
preset list — there is no enumerate interface the plugin can call — so the honest
version landed instead: an unset `agentPreset` triggers a startup warning that
names `standard` and the risk, and the harness pins it. Full validation of a
*wrong* name still waits on the live smoke test.

## 5. One process, or messages double

They run the bridge as a standalone node process and their final RULES line is a
warning to check the task manager for duplicate `node ...bridge.js` instances when
messages act strange. Being a Host plugin, this repo cannot double-instance the
bridge while the host runs once — a structurally better position, worth keeping in
mind before anyone suggests splitting the route out into its own process.

## What is theirs, not ours

The upstream project also runs a mode switcher, role injection, slang learning,
and a voice pipeline. None of that is part of this repo and nothing here should be
read as claiming it. This file is a citation list so the design choices in README
and ROADMAP have a source instead of just an opinion.
