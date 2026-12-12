## What changed, and why

One paragraph a person would write. "Fix bug" is not it. If you cannot say why the change exists, the change
is not ready.

## Which platform or layer this touches

- [ ] relay / adapters (`qq-bot/`)
- [ ] policy, memory, scheduling
- [ ] DSH bridge bundle (`dsh-onebot-bridge/`)
- [ ] docs, tests, CI, packaging
- [ ] something else: ______

## Evidence, not "it worked for me"

The bar here is that a reviewer can reproduce what you claim. Please include the actual output of the
commands you ran, not a description of them.

```sh
npm test                  # every offline suite
npm run test:mutation     # 26 mutants; report the kill rate, and name any survivor
npm run test:strength     # assertion-strength audit
node scripts/demo.mjs --mock
```

- Suites run: ______   checks: ______   failing: ______
- If you changed behaviour that tests cover: **paste the mutation result**. A test that does not fail when
  the behaviour is broken is not evidence, and mutation testing is how you find out.
- If something is still unverified, **write the word unverified** and say what would verify it. Do not let a
  green suite imply a claim you did not test.

## Known traps in this repository

Read these before you "fix" something and break it quietly:

1. **Locale-dependent tests.** A developer machine here is on a CJK locale; CI is not. Anything printing
   non-ASCII to a console must be checked under `PYTHONIOENCODING=cp1252`.
2. **CI must not write `__pycache__` into a bundle.** The suites assert the shipped tree stays clean, so
   `py_compile`/`compileall` in a workflow poisons its own subject. Use `ast.parse`.
3. **Do not add fixed sleeps to the harnesses.** Two assertions raced a 120 ms sleep and passed locally, red
   in CI. Wait on a condition.
4. **Do not accept OR-ed assertions** (`/already used|no such code/`). It hides dead code; that is exactly how
   a single-use guard survived deletion while the suite stayed green.
5. **Never print a token, cookie or signed URL.** Errors carry host and path only.
6. **The three `dsh-*` directories are link-installed by absolute path** in the Harness profile. Renaming or
   moving one breaks the installed profile and needs a restart.
7. **Do not run risk-controlled endpoints while "verifying" something.** `-352`/`-412` cool down the whole
   IP/fingerprint.

## Scope

Small, reviewable changes only. If this PR grows past one concern, split it. Drive-by refactors go in a
separate branch.

- Does this change user-visible behaviour, exit codes, or configuration shape? **yes / no**
- If yes: which docs mention it, and did you update them? ______

## Risk and compliance

If your change touches QQ login, signing, injection, posting, or anything that could look like evading a
platform control, say so explicitly in this section and explain why it stays inside `DISCLAIMER.md` §6. If it
does not stay inside that line, it will not be merged.

Fixes to this project's own discipline — better tests, killed mutants, honest documentation — are more welcome
than new features.
