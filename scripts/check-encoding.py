#!/usr/bin/env python3
"""Assert the encoding contract for every tracked text file.

Why this exists: PowerShell's Set-Content -Encoding UTF8 writes a BOM, and BOMs leaked into a JSON manifest
and a Python probe file here. The probe's BOM was worked around in CI with utf-8-sig instead of being fixed -
that is the pattern this check replaces.

Rule: .py/.mjs/.js/.json/.md/.yml must be BOM-free. Only .ps1 may carry one, because Windows PowerShell 5
misreads non-ASCII scripts without it.

    python scripts/check-encoding.py [root]
"""
import pathlib
import sys

BOM = b'\xef\xbb\xbf'
MAY_HAVE_BOM = {'.ps1'}
SKIP_DIRS = {'.git', 'node_modules', 'vendor', 'dist', 'sessions', '__pycache__', 'QQNT', '.pytest_cache'}
CHECK = {'.py', '.mjs', '.js', '.json', '.md', '.yml', '.yaml', '.txt', '.ps1'}

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else '.')
offenders = []
checked = 0
for path in sorted(root.rglob('*')):
    if not path.is_file() or path.suffix.lower() not in CHECK:
        continue
    if SKIP_DIRS & set(path.parts):
        continue
    checked += 1
    head = path.read_bytes()[:3]
    if head == BOM and path.suffix.lower() not in MAY_HAVE_BOM:
        offenders.append((str(path), 'unexpected BOM'))
    if head != BOM and path.suffix.lower() == '.ps1':
        # not a failure: PowerShell 7 reads BOM-less files fine. Flag only non-ASCII cases.
        body = path.read_bytes()
        if any(b > 127 for b in body[:4000]):
            offenders.append((str(path), 'non-ASCII .ps1 without a BOM (PowerShell 5 will misread it)'))

print(f'encoding contract: {checked} files checked')
if offenders:
    for name, why in offenders:
        print(f'  FAIL {name}: {why}')
    sys.exit(1)
print('  OK: BOM policy satisfied')
