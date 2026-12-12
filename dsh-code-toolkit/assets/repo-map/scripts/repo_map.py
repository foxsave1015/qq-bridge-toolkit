#!/usr/bin/env python3
"""Bounded repository map: scale, layout, entry points, dependencies, tooling.

Read-only. Prints one compact overview so an agent can locate code without walking the tree
or reading whole files. Every section is capped; truncation is reported, never hidden.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

LANGUAGE_BY_SUFFIX = {
    ".py": "Python", ".pyi": "Python", ".ipynb": "Notebook",
    ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript", ".jsx": "JSX",
    ".ts": "TypeScript", ".mts": "TypeScript", ".cts": "TypeScript", ".tsx": "TSX",
    ".vue": "Vue", ".svelte": "Svelte", ".astro": "Astro",
    ".go": "Go", ".rs": "Rust", ".java": "Java", ".kt": "Kotlin", ".kts": "Kotlin",
    ".c": "C", ".h": "C", ".cpp": "C++", ".cc": "C++", ".hpp": "C++", ".cxx": "C++",
    ".cs": "C#", ".fs": "F#", ".rb": "Ruby", ".php": "PHP", ".swift": "Swift",
    ".scala": "Scala", ".m": "Objective-C", ".dart": "Dart", ".ex": "Elixir", ".exs": "Elixir",
    ".lua": "Lua", ".r": "R", ".jl": "Julia", ".pl": "Perl", ".toml": "TOML",
    ".sh": "Shell", ".bash": "Shell", ".zsh": "Shell", ".ps1": "PowerShell",
    ".bat": "Batch", ".sql": "SQL", ".proto": "Protobuf", ".graphql": "GraphQL",
    ".html": "HTML", ".css": "CSS", ".scss": "SCSS", ".less": "LESS",
    ".md": "Markdown", ".markdown": "Markdown", ".rst": "reST", ".yaml": "YAML",
    ".yml": "YAML", ".json": "JSON", ".xml": "XML", ".txt": "Text",
}

IGNORE_DIRS = {
    ".git", ".hg", ".svn", "node_modules", "bower_components", "dist", "build",
    "out", "target", ".next", ".nuxt", ".venv", "venv", "env", "__pycache__",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", "coverage", ".nyc_output",
    "site-packages", ".cache", ".gradle", ".svelte-kit", "tmp", "temp", ".idea",
    ".vscode", ".turbo", ".parcel-cache", "wandb", ".dsh",
}

BINARY_SUFFIXES = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".pdf", ".zip", ".gz",
    ".tgz", ".bz2", ".xz", ".7z", ".rar", ".woff", ".woff2", ".ttf", ".otf", ".eot",
    ".mp3", ".mp4", ".mov", ".avi", ".webm", ".class", ".jar", ".war", ".so", ".dylib",
    ".dll", ".exe", ".bin", ".wasm", ".pyc", ".pyo", ".o", ".a", ".lib", ".obj",
    ".docx", ".xlsx", ".pptx", ".pdb", ".db", ".sqlite", ".sqlite3",
}

GENERATED_MARKERS = (".min.", ".map", ".generated.", ".gen.", "_pb.go", "_pb.ts", ".g.dart",
                     ".designer.cs", "snapshot.")
GENERATED_NAMES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json",
                   "go.sum", "cargo.lock", "poetry.lock", "uv.lock", "composer.lock", "shrinkwrap.json"}

ENTRY_HINTS = {
    "main", "index", "app", "cli", "server", "boot", "bootstrap", "run", "start", "mod",
    "lib", "__init__", "program", "application",
}

MANIFESTS = {
    "package.json", "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt",
    "go.mod", "cargo.toml", "gemfile", "pom.xml", "build.gradle", "build.gradle.kts",
    "composer.json", "project.csproj", "cmakelists.txt", "deno.json", "deno.jsonc",
}

TOOLING = {
    "dockerfile": "Docker", "docker-compose.yml": "Docker Compose", "makefile": "Make",
    ".editorconfig": "EditorConfig", ".gitignore": "Git ignore", ".gitattributes": "Git attributes",
    ".prettierrc": "Prettier", "eslint.config.js": "ESLint", ".eslintrc": "ESLint",
    "ruff.toml": "Ruff", ".ruff.toml": "Ruff", "mypy.ini": "mypy", "tsconfig.json": "TypeScript config",
    ".golangci.yml": "golangci-lint", "rustfmt.toml": "rustfmt", ".clang-format": "clang-format",
    "justfile": "just", "noxfile.py": "nox", "tox.ini": "tox", "conftest.py": "pytest config",
    "jest.config.js": "Jest", "vitest.config.ts": "Vitest", "playwright.config.ts": "Playwright",
    "vite.config.ts": "Vite", "vite.config.js": "Vite", "webpack.config.js": "webpack",
    "babel.config.js": "Babel", "biome.json": "Biome",
}

MAX_SCAN_BYTES = 4 * 1024 * 1024


def is_generated(name: str) -> bool:
    lowered = name.lower()
    if lowered in GENERATED_NAMES:
        return True
    return any(marker in lowered for marker in GENERATED_MARKERS)


def read_head(repo: Path) -> dict:
    head = repo / ".git" / "HEAD"
    info = {}
    try:
        ref = head.read_text(encoding="utf-8", errors="replace").strip()
        if ref.startswith("ref:"):
            branch = ref.split("/", 2)[-1]
            info["branch"] = branch
            packed = repo / ".git" / "packed-refs"
            sha = None
            try:
                for line in packed.read_text(encoding="utf-8", errors="replace").splitlines():
                    if line.endswith("/" + branch):
                        sha = line.split(" ", 1)[0]
                        break
            except OSError:
                sha = None
            if sha is None:
                loose = repo / ".git" / info["branch"].replace("/", os.sep)
                if loose.is_file():
                    sha = loose.read_text(encoding="utf-8", errors="replace").strip()
            if sha:
                info["head"] = sha[:10]
        else:
            info["head"] = ref[:10]
            info["branch"] = "(detached)"
    except OSError:
        return info
    try:
        config = (repo / ".git" / "config").read_text(encoding="utf-8", errors="replace")
        for index, line in enumerate(config.splitlines()):
            if line.strip() == "[remote \"origin\"]":
                for following in config.splitlines()[index + 1:index + 6]:
                    if following.strip().startswith("url ="):
                        info["remote"] = following.split("=", 1)[1].strip()
                        break
                break
    except OSError:
        pass
    return info


def walk(root: Path, ignore_dirs: set, max_depth: int):
    stack = [(root, 0)]
    while stack:
        current, depth = stack.pop()
        try:
            entries = sorted(current.iterdir(), key=lambda item: (item.is_file(), item.name.lower()))
        except OSError:
            continue
        for entry in entries:
            if entry.is_dir():
                if entry.name in ignore_dirs or entry.name.startswith(".") and depth >= 1 and entry.name not in {".github"}:
                    continue
                if depth + 1 <= max_depth:
                    stack.append((entry, depth + 1))
                continue
            yield entry, current


def collect(root: Path, ignore_dirs: set, max_depth: int) -> dict:
    languages: dict = {}
    dirs: dict = {}
    entries = {"files": 0, "skipped_large": 0, "binary": 0, "generated_files": 0, "generated_lines": 0}
    entry_points = []
    manifests = []
    tooling = []
    test_files = 0
    ci_workflows = []

    for path, parent in walk(root, ignore_dirs, max_depth):
        name = path.name
        lowered = name.lower()
        try:
            size = path.stat().st_size
        except OSError:
            continue
        suffix = path.suffix.lower()
        rel = path.relative_to(root).as_posix()

        if "/.github/workflows/" in "/" + rel:
            ci_workflows.append(rel)

        if lowered in MANIFESTS:
            manifests.append(rel)
        if lowered in TOOLING or lowered.startswith(".eslintrc") or lowered.startswith(".prettierrc"):
            tooling.append((rel, TOOLING.get(lowered, TOOLING.get(lowered.split(".")[0], "config"))))

        if is_generated(name):
            entries["generated_files"] += 1
            continue

        is_test = ("test" in lowered or "spec" in lowered) and suffix not in {".md", ".txt"}
        if is_test:
            test_files += 1

        language = LANGUAGE_BY_SUFFIX.get(suffix, suffix.lstrip(".").upper() or "(no suffix)")
        stats = languages.setdefault(language, {"files": 0, "lines": 0})
        stats["files"] += 1
        entries["files"] += 1

        lines = 0
        if suffix in BINARY_SUFFIXES:
            entries["binary"] += 1
        elif size > MAX_SCAN_BYTES:
            entries["skipped_large"] += 1
        else:
            try:
                with path.open("rb") as handle:
                    data = handle.read()
                lines = data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)
            except OSError:
                lines = 0
            stats["lines"] += lines

        relative_dir = parent.relative_to(root).as_posix()
        bucket = dirs.setdefault(relative_dir if relative_dir != "." else ".", {"files": 0, "lines": 0, "tests": 0})
        bucket["files"] += 1
        bucket["lines"] += lines
        if is_test:
            bucket["tests"] += 1

        stem = lowered.rsplit(".", 1)[0]
        if stem in ENTRY_HINTS or (stem in {"main", "app", "server"} and suffix in {".py", ".js", ".ts", ".go", ".rs", ".java"}):
            entry_points.append(rel)

    return {
        "languages": languages,
        "dirs": dirs,
        "entries": entries,
        "entry_points": entry_points,
        "manifests": manifests,
        "tooling": tooling,
        "test_files": test_files,
        "ci_workflows": ci_workflows,
    }


def section_lines(title: str, rows: list, top: int) -> list:
    lines = [f"## {title}"]
    if not rows:
        lines.append("- (none found)")
        return lines
    shown = rows[:top]
    lines.extend(shown)
    remaining = len(rows) - len(shown)
    if remaining > 0:
        lines.append(f"- ... {remaining} more (raise --top or narrow --root)")
    return lines


def render_markdown(root: Path, data: dict, top: int) -> str:
    out = [f"# Repository map: {root.as_posix()}"]
    vcs = data.get("vcs") or {}
    if vcs:
        facts = ", ".join(f"{key}={value}" for key, value in vcs.items())
        out.append(f"Git: {facts} (read from .git, no shell call)")

    languages = sorted(data["languages"].items(), key=lambda item: (-item[1]["lines"], item[0]))
    total_lines = sum(value["lines"] for value in data["languages"].values())
    out.append(f"Total: {data['entries']['files']} tracked-by-scan files, {total_lines:,} lines"
               f" (generated/lock excluded: {data['entries']['generated_files']}"
               f", binary: {data['entries']['binary']}"
               f", >4 MiB skipped: {data['entries']['skipped_large']})")

    out.append("")
    out.extend(section_lines("Scale by language", [
        f"- {language}: {value['files']} files, {value['lines']:,} lines" for language, value in languages
    ], top))

    out.append("")
    dirs = [(name, value) for name, value in data["dirs"].items() if value["files"] >= 1]
    dirs.sort(key=lambda item: (-item[1]["files"], item[0]))
    out.extend(section_lines("Densest directories", [
        f"- {name or '(root)'}: {value['files']} files, {value['lines']:,} lines"
        + (f", {value['tests']} test files" if value["tests"] else "")
        for name, value in dirs
    ], top))

    out.append("")
    out.extend(section_lines("Entry-point candidates", [f"- {item}" for item in sorted(set(data["entry_points"]))], top))

    out.append("")
    out.extend(section_lines("Manifests", [f"- {item}" for item in sorted(set(data["manifests"]))], top))

    out.append("")
    out.extend(section_lines("Tooling & pipelines", [
        f"- {path} ({label})" for path, label in sorted(set(data["tooling"]))
    ], top))

    if data["ci_workflows"]:
        out.append("")
        out.extend(section_lines("CI workflows", [f"- {item}" for item in sorted(set(data["ci_workflows"]))], top))

    out.append("")
    out.append("## Next step")
    out.append("- Locate a symbol with the search tool instead of re-walking this tree; the map only says where to look.")
    out.append(f"- Re-run with `--symbols` for an outline of top-level definitions, or `--format json` for machine-readable output.")
    return "\n".join(out)


def render_symbols(root: Path, ignore_dirs: set, top: int) -> list:
    """Outline top-level definitions for common languages: names only, no bodies."""
    import re

    patterns = {
        ".py": re.compile(r"^(?:async )?def (\w+)|^class (\w+)", re.MULTILINE),
        ".js": re.compile(r"^(?:export )?(?:async )?(?:function|class) (\w+)", re.MULTILINE),
        ".mjs": re.compile(r"^(?:export )?(?:async )?(?:function|class) (\w+)", re.MULTILINE),
        ".ts": re.compile(r"^(?:export )?(?:abstract )?(?:async )?(?:function|class|interface|type|enum) (\w+)", re.MULTILINE),
        ".tsx": re.compile(r"^(?:export )?(?:async )?(?:function|class|interface|type|enum) (\w+)", re.MULTILINE),
        ".go": re.compile(r"^func (?:\([^)]*\) )?(\w+)|^type (\w+)", re.MULTILINE),
        ".rs": re.compile(r"^(?:pub )?(?:async )?fn (\w+)|^(?:pub )?(?:struct|enum|trait) (\w+)", re.MULTILINE),
    }
    outline = []
    for path, _parent in walk(root, ignore_dirs, 6):
        pattern = patterns.get(path.suffix.lower())
        if pattern is None:
            continue
        try:
            if path.stat().st_size > MAX_SCAN_BYTES:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        names = []
        for match in pattern.finditer(text):
            name = next((group for group in match.groups() if group), None)
            if name and not name.startswith("_"):
                names.append(name)
        if names:
            outline.append(f"- {path.relative_to(root).as_posix()}: {', '.join(names[:12])}"
                           + (f" (+{len(names) - 12})" if len(names) > 12 else ""))
        if len(outline) >= top:
            outline.append(f"- ... truncated at {top} files (--top N for more)")
            break
    return outline


def main(argv: list) -> int:
    parser = argparse.ArgumentParser(description="Print a bounded map of a repository.")
    parser.add_argument("--root", default=".", help="Directory to map (default: current).")
    parser.add_argument("--format", choices=["md", "json"], default="md")
    parser.add_argument("--top", type=int, default=12, help="Max rows per section (default 12).")
    parser.add_argument("--max-depth", type=int, default=6, help="Directory depth to descend (default 6).")
    parser.add_argument("--ignore", action="append", default=[], help="Extra directory names to skip.")
    parser.add_argument("--symbols", action="store_true", help="Add a top-level definition outline.")
    args = parser.parse_args(argv)

    root = Path(args.root).expanduser()
    if not root.is_dir():
        print(f"error: --root is not a directory: {root}", file=sys.stderr)
        return 2
    root = root.resolve()

    data = collect(root, IGNORE_DIRS | set(args.ignore), args.max_depth)
    data["vcs"] = read_head(root)

    if args.symbols:
        data["symbol_outline"] = render_symbols(root, IGNORE_DIRS | set(args.ignore), max(args.top, 10))

    if args.format == "json":
        print(json.dumps({"root": str(root), **data}, ensure_ascii=False, indent=2))
        return 0

    print(render_markdown(root, data, max(args.top, 1)))
    if args.symbols:
        print("\n## Definition outline")
        print("\n".join(data["symbol_outline"]) or "- (none found)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
