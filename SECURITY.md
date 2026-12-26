# Security Policy

## The threat model is unusual, and worth stating before the mitigations

This software does two things that are individually dangerous and jointly worse:

1. it holds the credentials of a real QQ account, which is a channel to every person in that account's
   groups and friends list; and
2. it feeds a chat model whose output can then drive what the account says and which local files it
   sends.

The person who steers the model is not you. In a group chat it is **any member of that group**, whose
message becomes part of the prompt. So the interesting attack is not "hack the bot", it is: get the model
to make your account say something, or upload something, on purpose. Everything below exists for that
case.

## The boundary that actually matters: `mediaRoots`

A reply can request `[file: …]`, `[image: …]`, `[voice: …]`, `[video: …]`. Local paths are **refused
unless they sit under a configured `mediaRoots` directory**. That is not a convenience feature — without
it, one crafted group message turns your account into an exfiltration tool for `~/.ssh`, browser profiles
or anything else readable by the process. The confinement has its own suite (see `docs/quality.md` for the
measured count), including the traversal and symlink cases.

If you set `mediaRoots` to your home directory, you have deleted this control. Point it at a directory you
are willing to publish.

## Inbound authentication

The webhook accepts `Authorization: Bearer <token>` or `X-Signature: sha1=<HMAC-SHA1 of the raw body>`,
keyed on one shared `ONEBOT_TOKEN`. Failure states are fail-closed and announce themselves:

| state | answer |
|---|---|
| no token configured | `503` with a reason |
| token present, request unsigned or mismatched | `401` |
| sender not in `allowFrom` | ignored, and the log prints the id so you can decide |
| `allowFrom` empty | **everything is ignored** — an empty allowlist is closed, not open |

Bind the listener to `127.0.0.1`. There is no TLS and no replay window on the webhook: if you expose it on
a routable interface, anyone who can reach the port can drive your model and your account, and can replay
captured events. Putting a gateway on a VPS and pointing this at the world is the single worst
configuration we have seen described.

## Secrets

- `ONEBOT_TOKEN` is read from the environment or from `$DSH_HOME/.env`; `.env` is gitignored, and
  `scripts/set-ob11-token.mjs` writes the two sides without ever printing the value.
- Hosted model keys are referenced by **variable name** (`llm.apiKeyEnv`), never stored in
  `relay.config.json`, so a config file can be shared or screenshot without carrying a credential.
- Log lines are checked by test to exclude the token, the webhook secret and cookie-shaped values. If you
  find a path where one appears, that is a vulnerability: report it privately.
- **A transcript is data you have handed to the model endpoint.** With a hosted provider, your group chat
  leaves the machine. That is a decision about your contacts' privacy as much as your own; `docs/privacy.md`
  states what is sent.

## Third-party code is part of the attack surface

Every supported gateway ships binaries that hold your QQ session. `scripts/install-llbot.ps1` downloads a
pinned release and verifies its SHA-256 against the digest GitHub reports, and installs nothing if it does
not match. Do not substitute a mirror. Three gateways in this space died or went private in 2026, one
after a legal letter, and the surviving uploads on code-hosting mirrors are third-party binaries with no
provenance — see `docs/findings.md` and `DISCLAIMER.md` §4.

## Account risk is not a bug you can patch

Automating a personal QQ account is outside Tencent's terms. Restriction and permanent bans are normal
outcomes, and nothing here can make them unlikely. Use a throwaway account. `DISCLAIMER.md` is the
statement of what you accept, and it is not boilerplate: the ban list of this ecosystem is in it.

## Reporting

Open a [private security advisory](https://github.com/foxsave1015/qq-bridge-toolkit/security/advisories/new)
rather than an issue. Redact any token, cookie or signed URL from what you paste — including from your own
reproduction steps. If a report describes a way to make the account send a file outside `mediaRoots`, that
is the highest-priority class of bug this repository can have.
