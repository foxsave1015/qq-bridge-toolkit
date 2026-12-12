# Support

This is a one-person experimental project. There is no SLA, no roadmap to commit to, and no team. What you
can reasonably expect, and what to do instead when you need more.

## Before you open an issue

Nearly every failure in this stack is one of five things, and each is already diagnosable in about a minute:

1. **Run the offline demo.** `node scripts/demo.mjs --mock` exercises signing, wake policy, segmentation,
   commands and routing with no account and no model. If that fails, the bug is in this repository and is
   worth reporting. If it passes, the problem is in your gateway, credentials, or model endpoint.
2. **Check the port states.** `powershell -File scripts/qq-stack.ps1 status` prints which of 3080 / 3200 /
   3000 / 8080 are listening. `onebot 3000: closed` after a restart is expected until an account is logged in
   — the gateway refuses to serve events before then.
3. **Read the relay's own log lines.** Fail-closed states announce themselves: `503` means no token, `401`
   means the two sides are not sharing one value, `ignored message from private:123` means your `allowFrom`
   does not include that id. The log prints the id so you can add it.
4. **Check the model endpoint directly.** `curl -s http://127.0.0.1:8080/v1/models`. An empty reply with
   reasoning tokens is a generation-shape problem, not a bridge problem; see the `reasoningEffort` note in
   `docs/qq-setup.md`.
5. **Ask the gateway what it can do.** `node scripts/probe-gateway-actions.mjs` prints the shipped action
   tables and outbound segment types. Several "missing features" are simply not exposed by the gateway —
   posting to QQ Zone being the clearest example, measured and documented in `README.md`.

## When you report something

Include:

- the commit or release you are running, and your OS and Node version;
- the exact command and its **full output** (paste, not paraphrase);
- the diagnostic references from the log (`relay: ref ab7k3 …`) — one `grep` finds the whole story;
- whether `node scripts/demo.mjs --mock` passes;
- **redact every token, cookie, signed URL and QQ number you do not want public.** The project's own rule is
  that secrets never reach logs, so please do not put them in issues instead.

Use a [security advisory](https://github.com/foxsave1015/qq-bridge-toolkit/security/advisories/new) rather
than a public issue for anything that looks like a vulnerability.

## What support does not include

- **Getting past a signing-service Auth Token.** Every personal-QQ login path requires one; it is an external
  account, and no configuration in this repository can substitute for it. `node scripts/check-sign-token.mjs`
  tells you whether the token you obtained actually works.
- **Recovering a banned QQ account.** That is between you and Tencent; `DISCLAIMER.md` §3 is the reason the
  risk exists.
- **Fixing an upstream gateway.** If LuckyLilliaBot, Lagrange or Waylay breaks after a QQ update, this
  repository cannot repair it. Expect that to happen: three gateways died in 2026 (see `DISCLAIMER.md` §4).
- **Feature work driven by deadline.** Improvements to tests, documentation and measurement land fastest,
  because they are the parts that can be verified without an account.

## Where the design decisions live

`docs/handoff.md` is the operator's log for one specific machine and is not portable. The portable
reasoning is in `docs/findings.md` (what was measured), `docs/quality.md` (how claims are tested) and
`CHANGELOG.md`. If you disagree with a decision, open a discussion rather than an issue — most of them have a
measured reason behind them.
