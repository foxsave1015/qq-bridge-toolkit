---
name: repo-map
description: "Build a bounded map of a codebase before touching it: file counts, lines by language, densest directories, entry-point candidates, manifests, tooling, CI, and an optional definition outline. For 'where is this implemented', 'what depends on it', 'what does changing here affect'."
whenToUse: "When you need orientation in an unfamiliar repository, before searching for a symbol or editing a file, or when the user asks how a project is organized. Not a substitute for reading the implementation."
---

# Repository map

Orient before you search. One script prints a capped overview of the tree, so you know which
directories to search and which files to read, without walking the whole repository and without
burning context on file dumps.

## Run it

Resolve `scripts/repo_map.py` against this skill's base directory, then:

```sh
python scripts/repo_map.py --root <project-dir>
```

If `python` is not on PATH, call `load_workspace_dependencies` and run the script with the Python
executable it returns; do not install anything. The script needs Python 3.9 or newer and only the
standard library.

Options worth knowing:

- `--symbols` — adds a top-level definition outline (function/class/interface names) per file for
  Python, JavaScript, TypeScript, Go, and Rust. Use it to find where a symbol lives.
- `--top N` — rows per section (default 12).
- `--max-depth N` — how deep to descend (default 6).
- `--ignore NAME` — skip an extra directory name; repeat for several.
- `--format json` — machine-readable output for a script you are writing.

It is read-only: no writes, no network, and it reads `.git/HEAD` directly rather than calling `git`,
so it works in a confined shell.

## Read the output

Sections, in order: scale by language, densest directories, entry-point candidates, manifests,
tooling and pipelines, CI workflows. Generated files and lockfiles are counted but excluded from the
language line totals — the total line says how many were excluded. Truncation is always reported as
`... N more`; never assume you saw everything.

## What to do next

- The map says *where* to look. Locate the actual symbol with the session's search tool.
- If you are about to modify code, map first, then read only the files the map points to.
- Do not run the map twice on the same tree in one task. Raise `--top` or narrow `--root` instead.
- If the map says the repository is far larger than your context window, split the question by
  directory rather than re-running with a bigger cap.
