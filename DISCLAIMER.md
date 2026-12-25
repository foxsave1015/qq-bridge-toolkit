# Disclaimer — read this before you use, fork, or recommend this project

## 1. What this is

An **experimental** toolkit for connecting a QQ account to a chat model you choose. It is a hobbyist
integration, written and maintained by one person running it on their own machine. It is **not** production
software, **not** supported by anyone, and **not** endorsed by Tencent, QQ, Bilibili, DeepSeek, or the
maintainers of any gateway, model, or protocol project named in these documents.

Treat every component here as something that can break at any moment, because the layer it depends on has
already broken twice this year (see §4).

## 2. It is largely AI-assisted code, and we say so plainly

Most of this repository was written by an AI assistant under human direction, on a machine where a local
model does the reasoning. You will find that stated here rather than hidden in a commit trailer.

What that does not mean: "unverified, vibes-based, green because nothing was checked." The opposite
discipline is applied deliberately, because AI-written code is exactly the kind that looks finished:

- **1108 offline checks** across 16 suites in this repository, plus 326 Python tests in the sibling Bilibili toolkit, all runnable in about
  two minutes with no GPU, no QQ account and no model endpoint (`npm test`, `node scripts/demo.mjs --mock`).
- **Mutation testing** (`npm run test:mutation`): the source is deliberately broken 53 different ways —
  guards removed, clamps dropped, comparisons flipped — and the suite must go red. The first honest
  measurement was a **38% kill rate**; it is now **100%**, after one surviving mutant had to be replaced
  with a real flip because it was *equivalent* (removing it changed nothing). The history, including why
  100% needed that caveat, is in [`docs/quality.md`](docs/quality.md).
  That process found real defects in code already claimed complete: two different chat identities for one
  conversation, a debouncer that swallowed messages, an assertion written as `check(x, true)`, a test that
  referenced a variable that was never declared, and a `usedBy` guard that was unreachable dead code.
- **Claims are traced to sources.** Protocol behaviour quoted in these documents was read out of the
  installed gateway's own shipped code (for example the webhook signature format at
  `plugin-onebot11/lib/index.js:9010-9020`), or measured live with a command shown next to the number. Where
  something could not be verified, the text says **unverified** — the Telegram and Satori adapters, the
  `user-videos` endpoint, every hosted model path.
- Platform reality is checked rather than assumed: the bundle checker only failed in CI on a Western Windows
  console, because every developer machine in this project happens to use a CJK locale. That is recorded as a
  bug we would otherwise have shipped.

Read [`docs/quality.md`](docs/quality.md) before you trust a green badge anywhere in this repository.

## 3. Using a personal QQ account this way breaks Tencent's terms

The whole point — automating a personal QQ account — is what QQ's terms of service prohibit. Every route that
works today (LuckyLilliaBot, Lagrange, Waylay) is a third-party client or an injected process. Consequences
are not theoretical:

- The account can be rate-limited, forced offline, required to re-verify, restricted, or **permanently
  banned**. Community reports describe accounts lost after months of stable operation.
- Login for a personal account requires a **signing capability** you must obtain or host yourself. The
  available signing services gate that behind an account of their own, may revoke it, and can see
  credential-shaped material during the handshake. Evaluate that before you point a real account at it.
- Process injection of the official QQ client is precisely the activity that has drawn legal action in this
  ecosystem (§4). It also breaks whenever QQ updates.
- **Do not use an account you care about.** Use a dedicated throwaway account. Anything typed into it should
  be assumed visible to the platform, and to whoever operates the signing service.

This repository contains **no QQ client, no protocol implementation, no signing service, and no binary of
any kind**. It talks to a gateway you install yourself, under that gateway's own license. Nothing here is
provided to help you evade platform detection, and nothing here is a licence to do so.

## 4. The ground has already moved twice this year

This is not a stable ecosystem. What the record looks like as of 2026-12-12, checked rather than recalled:

| Project | State |
|---|---|
| NapCatQQ | ended 2026-11-12; repository cleared |
| SnowLuma | private 2026-11-09 after a Tencent legal letter; official repo and docs site both 404 |
| Every "SnowLuma" repository still on GitHub | third-party mirrors. A mirror owner can upload any bytes under any asset name. Treat release binaries there as hostile; the largest carries ~110k downloads |
| SnowCatQQ, announced as the successor | `archived` three days after it opened |
| LiteLoaderQQNT | official repository 404 |
| LLOneBot | renamed and redirected to LuckyLilliaBot, which is signing-based |
| LuckyLilliaBot | the only one still shipping releases; used by this project |

Upstream projects have received legal letters and been taken down. `bilibili-API-collect`, the documentation
source for the WBI signing table used by the sibling Bilibili toolkit, was taken down on 2026-01-28 after a
legal letter from Bilibili. Assume this can end at any time, with no notice and no migration path.

## 5. Where your data can leave

A local model closes exactly one of four paths. Details and verification commands:
[`docs/privacy.md`](docs/privacy.md).

1. **QQ's servers** — every message and upload, in plaintext. Inherent to using QQ.
2. **A signing service** — account identity, login metadata, potentially message payloads if you use someone
   else's host.
3. **The model endpoint** — your prompt plus conversation history. Loopback by default; this project warns at
   start-up if you point it somewhere else.
4. **Optional features** — vision, speech, memory embeddings. Each is off until you configure a provider.

An additional indirect path: `[image: <url>]` makes the **gateway** fetch a URL that model text proposed.
That is an outbound request and an SSRF surface, so it is disabled by default and local paths are confined to
directories you declare.

## 6. Intended use, and the line at it

In scope: talking to your own bot on your own account; experimenting with agent frameworks; personal
notification and reminder workflows; research into how these platforms behave.

Out of scope, and not something this project will help with: mass or unsolicited messaging; engagement
farming; impersonating a human to deceive someone; scraping at a rate the platform objects to; sockpuppet
networks; anything whose purpose is to hide that a bot is a bot. If your plan needs the account to look like
a person, the honest answer is that the account is not yours to spend that way.

## 7. No warranty, and not legal advice

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

You are responsible for whether your use complies with the terms of service of QQ/Tencent, Bilibili, your
model provider, and the laws of your jurisdiction. This document is a description of risk, not legal advice,
and it does not authorise anything.

## 8. By using this, you are stating

- you are acting on your own account or one you are permitted to operate;
- you have read §3 and accept that the account may be restricted or banned;
- you will not use it for the purposes listed as out of scope in §6;
- you understand §2: AI-assisted code with measurements you can reproduce, not a supported product.

If any of that is unacceptable to you, the right move is to not run this. That is a genuine recommendation,
not a disclaimer reflex.
