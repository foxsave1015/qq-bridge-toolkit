---
name: engineering-discipline
description: Non-negotiable working rules for this workspace, learned from mistakes actually made here. Use when writing or reviewing code, tests, docs, releases, CI, or when about to claim that something works. Covers trusting tool output, assertions that cannot fail, numbers you quote, flaky timing, credential handling, and the branch-protection workflow.
---

# Engineering discipline

Every item below traces to a defect that actually happened in this workspace. They are not style opinions;
each one is the cause of something that looked finished and was not.

## 1. Never trust a tool's success report

Read the file back after every edit.

- `batch_edit` reported `ok` for an edit that never touched the file, and `FAIL` for one that had been applied.
  Three separate times in one session. The verification is `Select-String` on the file, not the tool echo.
- A script that printed `CI runs the write suite` had matched no anchor and changed nothing. 40 tests existed
  that no CI job executed, and for three commits the claim of coverage was false.
- `python -c "…"` inside PowerShell corrupts quotes and backslashes. Use a written-out `.py` file, or the
  read/edit tools. This bit me five times in one day, including a path that turned into
  `E:\MC\1\MCendorllbotinllbotdata`.

Rule: after a change, run one command that proves the change is in the file. Prefer asserting the failure
case too — a check that has never been seen to fail is decoration.

## 2. An assertion must be able to fail, and must be shown failing

- `check('code cannot be reused', /already used|no such code/)` accepted either outcome, so deleting the
  single-use guard left the suite green. It also hid dead code: the handler deleted the entry, so the
  `usedBy` branch was unreachable.
- `check('latency tracked', lastLatencyMs > 0)` passed in six direct runs and failed under `spawnSync`:
  an instant mock answers within the same millisecond. Never assert against a clock you do not control —
  inject a fake clock, or make the provider measurably slow and assert the measurement.
- `sleeps[-1] >= MIN_INTERVALS` compares a real monotonic value to a floor the code computes as
  `floor - gap`, so it is strictly below the floor whenever any time has passed. Flaky by construction.
- A negative control that fails for the wrong reason still looks like success. When my index validator was
  called with a string instead of an object, it rejected both the good index and all four "malformed"
  controls with the same message: `must be an object`. The 4/4 result was meaningless.

Rule: for every check you add, state what would make it fail, and demonstrate it once.

## 3. Mutation testing, not pass counts

`npm run test:mutation` breaks the source on purpose (guards removed, clamps dropped, comparisons flipped)
and requires the suite to go red. First honest measurement: **38% kill rate** — a forged `X-Signature`, a
bypassed rate limiter, a removed fail-closed `503` and a deleted owner gate all left the suite green.
Current: 96% (25 of 26). The one survivor is documented by name, not deleted from the table.

Also report stale patterns separately: a mutation table is a test asset and drifts from the code it attacks,
and stale entries inflate the kill rate by shrinking the denominator.

## 4. Numbers you quote are claims; make a script enforce them

`scripts/count-checks.mjs` re-runs every suite and fails if any README, DISCLAIMER or quality note quotes a
different total. The first run caught six stale numbers (945, 964, 1021, relay 63, policy 46, routes 41) and
a Chinese README still describing the project's first-day totals — while confidently explaining why two
numbers differed.

Two traps found while building it, worth remembering:
- a keyword exemption ("the sentence mentions the sibling repo, skip it") excused exactly the wrong totals it
  was written to catch;
- a claim wrapped across a line break was invisible to a single-line regex, so the script printed
  "everything matches" while three files were wrong.

Rule: one counting method per unit. "Tests" (unittest), "checks" (assertion calls) and "suites" are different
things; say which.

## 5. Credentials: files, never strings; and prove the redaction works

- A suite wrote a cookie file **into the repository**, and `git add -A` staged it.
- The same mistake recurred the same day, a different file: a helper script ran `git add -A` at the repository root and committed **its own driver and its commit-message temp file** onto `main` (bilibili-toolkit PR #10). The npm `files` whitelist kept them out of the tarball, but they reached the public tree.
  The rule is therefore not "be careful with `git add -A`" but: never run `git add -A` from inside a script that itself lives in the repository. Stage named paths, or keep scratch files outside the tree, and make `.gitignore` refuse `*.tmp` and message temp files. Scratch files go in a
  unique temp dir with module teardown, and `.gitignore` backs that up.
- Replacing only the name leaks the value: `out.replace("SESSDATA=", "SESSDATA=<redacted>")` produced
  `SESSDATA=<redacted>SESSDATA-VALUE-…`. Match the whole `name=value` pair, and also scrub the literal values
  seen during the run.
- Error text must carry host and path only, never a query string: login and subtitle URLs embed credentials.
- Cookie values arrive in `Set-Cookie` headers, not the JSON body. A client that parses only the body reports
  a successful login holding nothing.

## 6. Cross-platform and cross-environment reality

- **Locale:** the bundle checker printed CJK titles and crashed with `UnicodeEncodeError` on a Western
  Windows console (cp1252). Every development machine here is on a CJK locale, so it passed locally and failed
  in CI. Check anything that prints non-ASCII under `PYTHONIOENCODING=cp1252`.
- **PATH:** `npm run test:counts` fails on this machine because `node` is not on PATH, while CI sets it.
  A documented command that only works in the maintainer's environment is a bug in the documentation.
- **Bytecode:** never run `py_compile`/`compileall` in a workflow that packages the tree; it writes
  `__pycache__` inside the bundle and trips the suite that asserts the shipped tree is clean. Use `ast.parse`.
- **Waits:** never `setTimeout(120)` in a harness. Wait on a condition; a fixed sleep raced a mock gateway
  and was red only in CI.

## 7. A release is the bytes in the archive, not the files you intended

- `full.zip` grew to **554 MB / 2074 files** because a 1.17 GB QQ client sitting in the workspace was swept
  in. Name filters are a list and lists go stale; the durable gates are file count and payload size, and both
  were verified to fire by planting a 5 MB file and a 420-file directory.
- The lite and 懒人 packages told the reader to consult `DISCLAIMER.md` while not containing it. `REQUIRED_*`
  now names it, and removing the whitelist entry makes the build refuse to publish.
- Unpack what you published and check it: hash against `SHA256SUMS.txt`, assert the files your own docs cite
  exist, assert no binaries are present, and run the demo from the extracted tree.
- Pin the timestamp (`--stamp`) so two builds are byte-identical; "reproducible" then means something.

## 8. Splitting a repository means the tests must run in the new place

After the Bilibili split, its 129 tests could not run at all: the suites hard-coded the old subdirectory
sixteen times. One `BUNDLE_DIR` constant replaced them. A split is real when CI on the new repository is
green, not when the files moved.

Verify independence with evidence: grep imports and manifest dependencies before claiming "no coupling".

## 9. Work with the protection, not around it

- Branch protection means you cannot push to `main`; open a branch, PR, wait for the required checks, squash
  merge. Configure required checks from the **actual job names** read from a completed run, and remember
  `strict` requires the branch to be current with `main` — a PR with 7/7 green can still be refused with
  "6 of 6 required status checks are expected".
- Squash merge changes the SHA. A branch cut from the *pre-squash* PR head produces a dirty merge and CI that
  never runs. Re-cut from current `main`.
- If you orphan a commit with a `reset --hard`, it is usually still in the object store: `git cat-file -t`,
  `git branch <name> <sha>`. Say what you did.
- Never put secrets or complex quoting in a shell string. For commit/PR bodies use a file (`git commit -F`);
  an escaped apostrophe once broke a command mid-way and left the commit unmade.

## 10. State what is unverified, in the same breath as what works

Claimed-complete-and-wrong in this workspace: memory and the scheduler (289 checks, **zero call sites**);
"native mode may not need a signing token" (it does — the gateway logs the same warning and never serves
events until one is configured); "QQ Zone posting" (measured absent across 1052 shipped gateway files).

Rule: every capability statement names its evidence — a test, a probe with its command, or `unverified`.
An external account, token, or captcha standing between you and proof is a finding to report, not a gap to
describe optimistically.

## 11. Encoding traps in the tools that write the fixes

- PowerShell `Set-Content -Encoding UTF8` writes a BOM. It put `\ufeff` at the start of a commit message in
  this repository, and it is why a `scripts/local.ps1` needed a BOM to run at all. Write message files with
  Python (`encoding='utf-8'`) — git messages never want a BOM, while PowerShell 5 wants one for non-ASCII
  `.ps1`. Know which consumer you are writing for instead of picking an editor default.
- Quoting through a shell argument is a corruption channel, not a convenience. Anything containing quotes,
  backslashes, CJK text, or an apostrophe goes into a file: `python file.py`, `git commit -F FILE`,
  `curl --data-binary @FILE`.
- Paths inside `python -c` / `node -e` one-liners got mangled into `E:\MC\1\MCendorllbotinllbotdata` here.
  Absolute paths belong in a written file.

## Companion skills, and which one wins

This workspace also carries general-purpose handbooks (`engineering-rigor`, `git-github`,
`project-conventions`, `human-style`, `repo-writing`, `python-conventions`, `javascript-conventions`,
`powershell-conventions`, `refactoring`, `performance`, `migration`, `github-account-ops`). They describe
good practice in general. This file is not a rival handbook: it is the list of **things that actually went
wrong here**, with the measurement that caught each one.

Where the two overlap, this file states the local rule and why:

- general: "verify with the right method for the change type" → here: run the specific commands in §1 and
  read the file back, because a tool's own success echo has been wrong in both directions
- general: "do not commit secrets" → here: never `git add -A` from inside a script that lives in the
  repository, because that committed a helper and its message file onto `main` twice
- general: "write human-looking docs" → here: numbers in documents are injected from a measured run
  (`npm run test:counts`), because four published totals here were wrong while reading perfectly naturally
