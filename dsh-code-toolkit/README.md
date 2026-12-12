# Code toolkit

Two read-only coding-support skills for DeepSeek Harness agent sessions, plus the Python scripts they
tell the model to run. The plugin registers one skill provider; it adds no tools, no model calls, and
no network access.

## Skills

| Skill | What it gives the agent |
|---|---|
| `repo-map` | A capped map of a repository: scale by language, densest directories, entry-point candidates, manifests, tooling, CI workflows, and with `--symbols` a top-level definition outline. |
| `change-review` | A diff summary: per-file added/removed lines, symbols recovered from hunk headers, and mechanical signals — leftover debug output, `TODO`/`FIXME`, credential-looking values, source changed without tests, whitespace-only churn, oversized additions. |

Both appear in the session's skill catalog; the agent loads one with the `skill` tool when the task
matches. Nothing runs automatically.

## Requirements

Python 3.9 or newer on the session's shell. `change-review` prefers `git` and falls back to reading a
diff file (`--diff-file changes.diff`) when the sandbox cannot execute it.

## Configuration

The patch inserts one row with no options:

```yaml
- insert:
    - id: code-toolkit
      name: '@local/dsh-code-toolkit'
      config: {}
```

Disable the bundle in **Plugins** to remove both skills from every new session. Existing sessions keep
the catalog they started with.

## Layout

```
assets/repo-map/SKILL.md         skill body
assets/repo-map/scripts/repo_map.py
assets/change-review/SKILL.md
assets/change-review/scripts/change_review.py
```

`SKILL.md` files are re-read on every load, so editing a skill body needs no reinstall; adding or
removing a skill directory does.

## `engineering-discipline`

A working checklist rather than a tool: it is loaded whenever code, tests, docs, releases or CI are being
written or reviewed. Every item in it names a defect that actually happened here — a CI step that was
reported as added but never was, an assertion that accepted either outcome, a release archive that grew to
554 MB because a QQ client was in the workspace, a cookie file a wide `git add` staged, a validator that
rejected good and bad input alike for the same wrong reason.

It exists because these failures repeat across sessions, and a rule that lives only in a conversation is lost
with the conversation.
