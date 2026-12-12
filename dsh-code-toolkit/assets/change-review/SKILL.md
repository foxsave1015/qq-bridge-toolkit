---
name: change-review
description: "Self-review a pending change set: per-file added/removed line counts, symbols touched per hunk, and machine-detectable signals (leftover debug output, TODO/FIXME, credential-looking values, source changed without tests, whitespace-only churn, oversized additions). For reviewing your own diff before reporting it as done."
whenToUse: "After writing code and before claiming it works, when the user asks you to review a diff or PR, or when a change set is large enough that re-reading every file costs more context than it saves."
---

# Change self-review

Review the change set itself, not the whole repository. The script summarizes a diff and flags the
things a model reliably misses in its own output.

## Run it

Resolve `scripts/change_review.py` against this skill's base directory.

```sh
python scripts/change_review.py --repo <project-dir>
```

If `python` is not on PATH, call `load_workspace_dependencies` and run the script with the Python
executable it returns; the script needs Python 3.9 or newer and only the standard library.

The default scope is the working tree against `HEAD`. Other scopes: `--base <ref>` (compare against a
branch or tag), `--range A..B`, `--staged` (only what is staged).

## When `git` cannot be executed

In a confined shell the `git` executable may be unavailable. The script then exits with a code-3
message and a fallback recipe: dump the diff with the tools the session does have, then read it back:

```sh
git diff --unified=0 > changes.diff
python scripts/change_review.py --diff-file changes.diff
```

A `--diff-file` review has no numstat or git status: added and removed lines are counted from the
diff payload, file letters come from the diff headers, and no whitespace-churn check runs. Say so in
your report.

## Read the output

- **Files** — largest change first, with status letter; generated/lockfile and secret-suspect paths
  are labeled.
- **Touched symbols** — names recovered from `@@ ... @@` hunk headers: the functions the hunks sit in.
- **Signals**, split by confidence:
  - *Fix before commit* — credential-looking values. A match is a suspicion, not a verdict: confirm
    the value is real before calling it a leak, and treat a placeholder (`example`, `changeme`,
    `<token>`) as a false positive. Never echo a real secret back into the conversation or a file.
  - *Check on purpose* — leftover debug printing, `TODO`/`FIXME`/`HACK`.
  - *Probably a placeholder* — low-confidence credential matches.
- **Structure checks** — source changed with no test changed, whitespace-only reformat, single-file
  additions over 300 lines.

Truncation is reported (`... N more`), so a clean-looking tail may be hidden: raise `--top` or
`--max-signals` when a section is cut.

## Finish the review

The script only finds mechanical smells. Then reason about the change:

1. Correctness and boundaries — off-by-one, empty input, missing await, error paths, nil/undefined.
2. Concurrency and state — shared mutable data, ordering, retry and cancellation behavior.
3. Whether the diff matches what was asked — no drive-by reformatting, no unrequested files.
4. Whether the tests that exist actually cover the new behavior.

Where the session also has the `code-review` skill, load it for the layered checklist and report both
mechanical signals and reasoning findings. Cap the report: list each issue with its file:line and a
one-line fix, ordered by severity.
