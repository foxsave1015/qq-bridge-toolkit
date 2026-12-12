# Privacy and data flow

What actually leaves the machine, measured rather than asserted.

## Measured on this box, 2026-12-12 (no QQ account logged in yet)

```
strata (local 125B engine)   established: 0    non-loopback: 0
node (gateway + relay)       established: 0
listeners                    127.0.0.1:8080, 127.0.0.1:3080, 127.0.0.1:3200
```

A local model removes exactly one disclosure path: the inference itself. It does not make the rest of the
chain private, and it is worth being precise about that, because "local model" is easy to mistake for
"nothing leaves the machine".

## The four places data can leave

| # | Path | What leaks | Controlled by | Default here |
|---|---|---|---|---|
| 1 | **QQ servers** | Every message you send and receive, in plaintext, plus media files you upload. This is the platform, not the model. | unavoidable while using QQ | — |
| 2 | **Signing service** | For protocol login: account identity, login time, and (with a third-party signer) message payloads may be visible to its operator. | gateway choice + whose signer you use | external account required |
| 3 | **Model endpoint** | The prompt plus chat history — i.e. everything in the conversation. | `llm.baseURL` | warns loudly at start-up when it is not loopback |
| 4 | **Optional features** | `vision` (images), `speech` TTS/ASR (audio + text), `memory` embeddings (text fragments) — each is a separate provider you may enable. | per-feature provider config | **off until configured** |

Plus one indirect path worth knowing about: `[image: https://…]` makes the **gateway** fetch that URL.
That is an outbound request driven by text a stranger on QQ can influence, so it is also an SSRF surface.
`allowImageUrls` therefore defaults to `false`; enable it deliberately.

## What the code does about it

- Local media paths are resolved and refused unless inside `mediaRoots` (see `qq-bot/outbound.mjs`), and
  path traversal is rejected after resolution. Covered by `tests/outbound_test.mjs`.
- Secrets never appear in output: `ONEBOT_TOKEN` and provider keys are read from the environment or
  `$DSH_HOME/.env` and printed only as `<N chars>`; gateway errors are reduced to host+path because a
  signed media URL carries credentials in its query string.
- The relay has no tool execution: a chat message can produce a reply and a media part, nothing else. No
  shell, no filesystem access outside the media roots.
- Listeners bind `127.0.0.1`. Binding `0.0.0.0` requires a token, and the gateway refuses to start
  otherwise.
- Transcripts and memory are plain files under `qq-bot/sessions/` and the memory store — on disk, in your
  home directory, unencrypted. Treat that directory as personal data (it is gitignored).

## How to verify it yourself, on your machine

```powershell
# 1. who is listening, and on which interface
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 3080,3200,3000,8080 } |
  Select-Object LocalAddress, LocalPort, OwningProcess

# 2. what the model process actually talks to (should be nothing off-box)
$pids = (Get-Process strata).Id
Get-NetTCPConnection -State Established | Where-Object { $pids -contains $_.OwningProcess -and $_.RemoteAddress -notlike '127.*' }

# 3. what the relay and gateway talk to
Get-NetTCPConnection -State Established | Where-Object { $_.OwningProcess -in (Get-Process node).Id } |
  Select-Object RemoteAddress, RemotePort
```

On Linux: `ss -ttnp | grep -E 'strata|node'`.

## If you want the strictest setup

1. Keep `llm.baseURL` on loopback. The relay warns when you do not.
2. Leave `allowImageUrls: false`.
3. Do not configure `vision`, `speech`, or memory embeddings — every one of them is opt-in and sends
   content to its provider.
4. Understand that paths 1 and 2 above are inherent to using a QQ account through a third-party gateway;
   no configuration here removes them. If that matters to your use case, do not run this with an account
   that contains anything you would not want Tencent to see.
