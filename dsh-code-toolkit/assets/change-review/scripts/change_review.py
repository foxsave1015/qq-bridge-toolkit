#!/usr/bin/env python3
"""Change self-review: what moved, which symbols it touched, and machine-detectable risk signals.

Read-only. It summarizes a diff so an agent reviews the risky parts instead of re-reading every
changed file. Falls back to a unified-diff file when the `git` executable cannot be run here.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

MAX_SCAN_BYTES = 2 * 1024 * 1024

DEBUG_PATTERNS = [
    (r"\bconsole\.(log|debug|info|warn)\s*\(", "console logging left in"),
    (r"\bdebugger\b", "`debugger` statement"),
    (r"\bprint\s*\(", "print() output"),
    (r"\bfmt\.(Print|Printf|Println)\s*\(", "fmt printing"),
    (r"\bSystem\.(out|err)\.print", "System.out printing"),
    (r"\b(var_dump|print_r|error_log)\s*\(", "PHP debug output"),
    (r"\b(NSLog|println!|Log\.(d|e|i|v))\s*\(", "platform logging"),
]

# Unfinished-work markers live in comments as often as in code, so these run on comment lines too.
MARKER_PATTERNS = [
    (r"\bTODO\b|\bFIXME\b|\bHACK\b|\bXXX\b", "unfinished-work marker"),
]

SECRET_PATTERNS = [
    (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", "private key block"),
    (r"\bAKIA[0-9A-Z]{16}\b", "AWS access key id"),
    (r"\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}", "GitHub token"),
    (r"\bxox[baprs]-[A-Za-z0-9-]{10,}", "Slack token"),
    (r"(api[_-]?key|apikey|secret|access[_-]?token|auth[_-]?token|password|passwd|private[_-]?key)"
     r"\s*[:=]\s*['\"]?[A-Za-z0-9_\-/+=]{16,}", "credential-looking assignment"),
]

PLACE_VALUE = re.compile(r"(?i)(example|changeme|placeholder|dummy|sample|your[_-]?|xxx+|<[^>]+>|test)")
TESTISH = re.compile(r"(?i)(^|/)(tests?|specs?|__tests__|testfixtures)(/|$)|[._-](test|spec)\.[a-z]+$|(^|/)(test|spec)_[^/]+$")
GENERATEDISH = re.compile(r"(?i)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|cargo\.lock|poetry\.lock"
                          r"|uv\.lock|\.min\.[a-z]+$|\.map$|\.generated\.|_pb\.go$|\.g\.dart$|/dist/|/build/)")
ENVISH = re.compile(r"(?i)(^|/)\.env($|[.])|\.secret|credentials\.(json|ya?ml)$|\.pem$|\.p12$|id_rsa")


def run_git(repo: Path, args: list) -> str:
    result = subprocess.run(["git", "-C", str(repo)] + args, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", check=False)
    if result.returncode != 0:
        message = (result.stderr or result.stdout or "").strip()
        raise RuntimeError(f"git {' '.join(args)} failed: {message or result.returncode}")
    return result.stdout


def scope_git(repo: Path, base: str | None, staged: bool, diff_range: str | None) -> dict:
    diff_args = []
    if diff_range:
        diff_args = [diff_range]
    elif base:
        diff_args = [base]
    elif staged:
        diff_args = ["--cached"]
    numstat = run_git(repo, ["diff", "--numstat"] + diff_args)
    name_status = run_git(repo, ["diff", "--name-status"] + diff_args)
    unidiff = run_git(repo, ["diff", "--unified=0"] + diff_args)
    try:
        whitespace = run_git(repo, ["diff", "--ignore-all-space", "--numstat"] + diff_args)
    except RuntimeError:
        whitespace = ""
    untracked = "" if (base or diff_range or staged) else run_git(repo, ["ls-files", "--others", "--exclude-standard"])
    try:
        branch = run_git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).strip()
    except RuntimeError:
        branch = "?"
    return {"numstat": numstat, "name_status": name_status, "unidiff": unidiff,
            "whitespace": whitespace, "untracked": untracked, "branch": branch}


def parse_numstat(text: str) -> dict:
    files = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        added, deleted, path = parts[0], parts[1], parts[-1]
        files[path] = {"added": int(added) if added.isdigit() else 0,
                       "deleted": int(deleted) if deleted.isdigit() else 0}
    return files


def parse_status(text: str) -> dict:
    status = {}
    for line in text.splitlines():
        parts = line.split("\t")
        if not parts:
            continue
        code = parts[0][0] if parts[0] else "M"
        path = parts[-1]
        status[path] = code
    return status


def parse_unidiff(text: str) -> tuple:
    """Return (per-file added lines with line numbers, touched symbol hints, per-file removed counts)."""
    added = {}
    removed = {}
    symbols = {}
    current = None
    new_line = 0
    last_old = None
    for line in text.splitlines():
        if line.startswith("--- "):
            candidate = line[4:].strip()
            if candidate.startswith("a/"):
                candidate = candidate[2:]
            last_old = None if candidate == "/dev/null" else candidate
            continue
        if line.startswith("+++ "):
            path = line[4:].strip()
            if path.startswith("b/"):
                path = path[2:]
            # A deletion names /dev/null on the new side; attribute its removals to the old path.
            current = last_old if path == "/dev/null" else path
            if current is not None:
                added.setdefault(current, [])
                removed.setdefault(current, 0)
            continue
        if line.startswith("diff --git") or line.startswith("index "):
            continue
        match = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$", line)
        if match:
            new_line = int(match.group(1))
            hint = (match.group(3) or "").strip()
            if current is not None and hint and hint not in symbols.setdefault(current, set()):
                symbols[current].add(hint[:80])
            continue
        if current is None:
            continue
        if line.startswith("+"):
            added[current].append((new_line, line[1:]))
            new_line += 1
        elif line.startswith("-"):
            removed[current] = removed.get(current, 0) + 1
            continue
        else:
            new_line += 1
    return added, symbols, removed


def scan_lines(items: list) -> list:
    signals = []
    for path, line_number, text in items:
        stripped = text.strip()
        if not stripped:
            continue
        is_comment = stripped.startswith(("//", "#", "*", "/*", "<!--", "--", ";"))
        for pattern, reason in SECRET_PATTERNS:
            if re.search(pattern, stripped):
                confidence = "low" if PLACE_VALUE.search(stripped) else "high"
                signals.append((confidence, path, line_number, reason, snippet(stripped)))
                break
        for pattern, reason in MARKER_PATTERNS:
            if re.search(pattern, stripped):
                signals.append(("medium", path, line_number, reason, snippet(stripped)))
                break
        if is_comment:
            continue
        for pattern, reason in DEBUG_PATTERNS:
            if re.search(pattern, stripped):
                signals.append(("medium", path, line_number, reason, snippet(stripped)))
                break
    return signals


def snippet(text: str) -> str:
    cleaned = " ".join(text.strip().split())
    return cleaned if len(cleaned) <= 90 else cleaned[:87] + "..."


def scan_untracked(repo: Path, paths: list) -> list:
    items = []
    for relative in paths:
        path = repo / relative
        try:
            if not path.is_file() or path.stat().st_size > MAX_SCAN_BYTES:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for number, line in enumerate(text.splitlines(), start=1):
            items.append((relative, number, line))
    return items


def main(argv: list) -> int:
    parser = argparse.ArgumentParser(description="Summarize a diff and flag review-worthy signals.")
    parser.add_argument("--repo", default=".", help="Repository directory (default: current).")
    parser.add_argument("--base", help="Compare against this ref (working tree vs BASE).")
    parser.add_argument("--range", dest="diff_range", help="Compare a range such as A..B.")
    parser.add_argument("--staged", action="store_true", help="Only staged changes.")
    parser.add_argument("--diff-file", help="Read a unified diff from a file instead of calling git.")
    parser.add_argument("--top", type=int, default=15, help="Max rows per section (default 15).")
    parser.add_argument("--max-signals", type=int, default=40, help="Cap on reported signals (default 40).")
    args = parser.parse_args(argv)

    repo = Path(args.repo).expanduser().resolve()
    top = max(args.top, 1)
    whitespace: dict = {}

    if args.diff_file:
        text = Path(args.diff_file).read_text(encoding="utf-8", errors="replace")
        unidiff_text, branch, untracked = text, "(from diff file)", []
        files, status = {}, {}
        headers = list(re.finditer(r"^diff --git a/(\S+) b/(\S+)", text, re.MULTILINE))
        for index, header in enumerate(headers):
            old, new = header.group(1), header.group(2)
            block_end = headers[index + 1].start() if index + 1 < len(headers) else len(text)
            block = text[header.end():block_end]
            path = new if new != "/dev/null" else old
            if "new file mode" in block:
                code = "A"
            elif "deleted file mode" in block:
                code = "D"
            elif "rename from " in block:
                code = "R"
            else:
                code = "M"
            files[path] = {"added": 0, "deleted": 0}
            status[path] = code
    else:
        if not (repo / ".git").exists():
            for candidate in (repo.parent, repo.parent.parent):
                if (candidate / ".git").exists():
                    repo = candidate
                    break
        try:
            collected = scope_git(repo, args.base, args.staged, args.diff_range)
        except FileNotFoundError:
            print("error: `git` could not be run here. Dump the diff and re-run:\n"
                  "  git diff --unified=0 > changes.diff && python change_review.py --diff-file changes.diff",
                  file=sys.stderr)
            return 3
        except RuntimeError as error:
            print(f"error: {error}", file=sys.stderr)
            return 3
        numstat_text, status_text, unidiff_text = collected["numstat"], collected["name_status"], collected["unidiff"]
        branch, untracked = collected["branch"], collected["untracked"].split("\n")
        untracked = [item for item in untracked if item.strip()]
        files, status = parse_numstat(numstat_text), parse_status(status_text)
        for path in untracked:
            try:
                lines = len((repo / path).read_text(encoding="utf-8", errors="replace").splitlines())
            except OSError:
                lines = 0
            files[path] = {"added": lines, "deleted": 0}
            status[path] = "U"
        whitespace = parse_numstat(collected["whitespace"])

    added_lines, symbols, removed_counts = parse_unidiff(unidiff_text)
    if args.diff_file:
        # No numstat in a bare diff: count the +/- payload lines instead.
        for path, value in files.items():
            value["added"] = len(added_lines.get(path, []))
            value["deleted"] = removed_counts.get(path, 0)

    scope = "staged" if args.staged else (args.diff_range or args.base or "working tree vs HEAD")
    total_added = sum(value["added"] for value in files.values())
    total_deleted = sum(value["deleted"] for value in files.values())
    print(f"# Change review: {repo.as_posix()}")
    print(f"Scope: {scope} | branch: {branch} | files: {len(files)} | +{total_added} -{total_deleted}")
    if not files:
        print("\nNo changes found in this scope.")
        return 0

    print("\n## Files (largest first)")
    ordered = sorted(files.items(), key=lambda item: (-(item[1]["added"] + item[1]["deleted"]), item[0]))
    for path, value in ordered[:top]:
        flags = []
        if GENERATEDISH.search(path):
            flags.append("generated/lock")
        if ENVISH.search(path):
            flags.append("secret-suspect path")
        print(f"- {status.get(path, 'M')} {path}: +{value['added']} -{value['deleted']}"
              + (f" [{', '.join(flags)}]" if flags else ""))
    if len(ordered) > top:
        print(f"- ... {len(ordered) - top} more files (--top N for more)")

    symbol_rows = [f"- {path}: {'; '.join(sorted(hints))}" for path, hints in symbols.items() if hints]
    if symbol_rows:
        print("\n## Touched symbols (from hunk headers)")
        for row in symbol_rows[:top]:
            print(row)
        if len(symbol_rows) > top:
            print(f"- ... {len(symbol_rows) - top} more files with hunk context")

    items = [(path, number, line) for path, pairs in added_lines.items() for number, line in pairs]
    if untracked:
        items.extend(scan_untracked(repo, untracked))
    signals = scan_lines(items)

    print("\n## Signals")
    if not signals:
        print("- none detected by these patterns; they cover leftovers and credential-looking values, not logic bugs")
    grouped = {"high": [], "medium": [], "low": []}
    for signal in signals:
        grouped[signal[0]].append(signal)
    labels = {"high": "Fix before commit", "medium": "Check on purpose", "low": "Probably a placeholder"}
    budget = max(args.max_signals, 0)
    shown = 0
    for level in ("high", "medium", "low"):
        rows = grouped[level]
        if not rows:
            continue
        print(f"### {labels[level]} ({len(rows)})")
        take = rows[: max(budget - shown, 0)]
        for _, path, number, reason, excerpt in take:
            print(f"- {path}:{number} {reason}: {excerpt}")
        shown += len(take)
        if shown >= budget:
            break
    if len(signals) > shown:
        print(f"- ... {len(signals) - shown} further signals suppressed (--max-signals N)")

    touched_tests = [path for path in files if TESTISH.search(path)]
    source_changes = [path for path in files if not TESTISH.search(path) and not GENERATEDISH.search(path)]
    print("\n## Structure checks")
    if source_changes and not touched_tests:
        print(f"- no test or spec file changed while {len(source_changes)} source file(s) did")
    elif touched_tests:
        print(f"- tests touched: {', '.join(touched_tests[:6])}"
              + (f" (+{len(touched_tests) - 6})" if len(touched_tests) > 6 else ""))
    big = [path for path, value in files.items() if value["added"] > 300]
    if big:
        print(f"- large single-file additions: {', '.join(big[:6])} (>300 lines each)")
    if whitespace:
        noise = [path for path, value in whitespace.items()
                 if value["added"] + value["deleted"] == 0 and files.get(path, {}).get("added", 0) > 0]
        if noise:
            print(f"- whitespace-only reformat: {', '.join(noise[:6])}"
                  + (f" (+{len(noise) - 6})" if len(noise) > 6 else ""))
    elif args.diff_file:
        print("- read from a diff file: status letters come from diff headers and no whitespace-churn check ran")

    print("\n## Next step")
    print("- Read the flagged lines and the largest files only; do not re-read the whole diff.")
    print("- For the layered checklist (correctness, boundaries, concurrency, security, performance, maintainability),")
    print("  load the code-review skill if the session has it.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
