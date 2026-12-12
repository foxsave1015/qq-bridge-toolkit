---
name: Bug report
about: Something in the relay, the scripts or the bridge did not do what the docs
  say
title: 'relay: '
labels: bug
assignees: foxsave1015

---

<!--
Never paste a token. ONEBOT_TOKEN is both the bearer value and the HMAC key; anything that prints it
belongs in your gateway's log, not in a public issue. `--check` masks it on purpose - use that output.

Most reports end here, because the failure is in the wiring rather than the code. Fill in the checklist
from docs/qq-setup.md §5 first and say which row you matched:

| Symptom | Cause |
|---|---|
| 503 from the relay | no ONEBOT_TOKEN in the environment or $DSH_HOME/.env |
| 401 | the two sides are not sharing one value |
| 405 | the gateway is not POSTing (wrong method or wrong path) |
| 200 {} and nothing in the log | sender not in allowFrom (the log names the id) |
| 200 {} and a reply in the log, nothing in QQ | onebotUrl wrong, or no QQ account is logged in |
| send_msg ... failed (model already answered) | the model worked; delivery did not |
| empty model reply | llm.reasoningEffort is not "none" and the budget went to reasoning |
| no reply at all, no error | message segments: OneBot 11 uses data.text, not text |
-->

**What happened**

**What you expected**

**Environment**

- package or checkout: lite / full / git (which version or commit)
- OS:
- Node (`node -v`):
- model endpoint: local llama.cpp / Ollama / vLLM / LM Studio / hosted provider (which one, no keys)
- gateway and version:
- relay route: `qq-bot/qq_relay.mjs` or the `dsh-onebot-bridge` plugin

**`node qq-bot/qq_relay.mjs --check` output** (secrets are masked; keep it masked)

```
paste here
```

**Ports at the time of the failure** (`scripts/qq-stack.ps1 status`, or `ss -ltn` / `netstat -ano`)

```
paste here
```

**Relevant log lines** (relay and gateway; redact tokens and QQ numbers if you need to)

```
paste here
```

**Is a QQ account logged into the gateway?** yes / no — note that the gateway keeps its OneBot 11 HTTP
server closed until an account is active, so `onebot 3000: closed` with no login is expected behaviour, not
a bug in this repository.
