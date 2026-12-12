"""Check a DSH bundle's display resources and manifest consistency (no browser needed)."""
import json
import os
import sys
import xml.etree.ElementTree as ET

# This checker prints localized bundle titles. On an English Windows console the default stdout
# codec is cp1252 and a CJK title raises UnicodeEncodeError - which is exactly what happened in CI,
# where the check passed on every developer machine because their locale could encode the text.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8")
    except (AttributeError, ValueError):  # pragma: no cover - redirected streams without reconfigure
        pass

root = sys.argv[1]
problems = []

with open(os.path.join(root, "package.json"), encoding="utf-8") as handle:
    manifest = json.load(handle)
print("name:", manifest["name"], "| version:", manifest["version"], "| type:", manifest.get("type"))

patch = (manifest.get("dsh") or {}).get("bundle", {}).get("patch")
if not patch or not os.path.isfile(os.path.join(root, patch.lstrip("./"))):
    problems.append("dsh.bundle.patch missing or not a file")
else:
    print("patch ok:", patch)

for subpath, target in (manifest.get("exports") or {}).items():
    if "*" in subpath:
        continue
    if not os.path.isfile(os.path.join(root, target.lstrip("./"))):
        problems.append(f"export {subpath} -> missing {target}")

for entry in manifest.get("files", []):
    base = entry.rsplit("/", 1)[0] if "*" in entry else entry
    if not os.path.exists(os.path.join(root, base)):
        problems.append(f"files entry missing: {entry}")

stray = []
for directory, names, _files in os.walk(root):
    for name in names:
        if name == "__pycache__":
            stray.append(os.path.join(directory, name))
if stray:
    problems.append(f"stray directories would ship: {stray}")

for locale in ("en", "zh"):
    path = os.path.join(root, "locale", locale + ".json")
    if not os.path.isfile(path):
        problems.append(f"locale/{locale}.json missing")
        continue
    with open(path, encoding="utf-8") as handle:
        meta = (json.load(handle) or {}).get("meta") or {}
    title, description, detail = meta.get("title"), meta.get("description"), meta.get("detail")
    print(f"locale {locale}: title={title!r} desc_chars={len(description or '')} detail={detail!r}")
    if not title or not description:
        problems.append(f"locale {locale} missing meta.title/description")
    if detail and not os.path.isfile(os.path.join(root, detail)):
        problems.append(f"locale {locale} declares a missing detail document: {detail}")

icon_path = os.path.join(root, "icon.svg")
size = os.path.getsize(icon_path)
print("icon.svg bytes =", size, "(limit 262144)")
if size > 256 * 1024:
    problems.append("icon exceeds 256 KiB")
svg = ET.parse(icon_path).getroot()
if not svg.tag.endswith("svg"):
    problems.append("icon root is not <svg>")
for need in ("width", "height", "viewBox"):
    if need not in svg.attrib:
        problems.append(f"icon missing {need}")
tags, ids = [], []
for element in svg.iter():
    tags.append(element.tag.split("}")[-1])
    if "id" in element.attrib:
        ids.append(element.attrib["id"])
forbidden = {"script", "style", "text", "image", "foreignObject", "animate", "animateTransform", "set"}
if set(tags) & forbidden:
    problems.append(f"icon contains forbidden elements: {sorted(set(tags) & forbidden)}")
if len(ids) != len(set(ids)):
    problems.append("icon has duplicate ids")
external = [value for element in svg.iter() for value in element.attrib.values()
            if str(value).startswith(("http:", "//", "url(http"))]
if external:
    problems.append(f"icon references external resources: {external}")
print("icon elements:", sorted(set(tags)), "| ids:", ids)

assets = os.path.join(root, "assets")
if not os.path.isdir(assets):
    print("no assets/ directory: this bundle contributes no skills")
for name in sorted(os.listdir(assets)) if os.path.isdir(assets) else []:
    skill = os.path.join(assets, name, "SKILL.md")
    if not os.path.isfile(skill):
        problems.append(f"asset {name} has no SKILL.md")
        continue
    declared = None
    for line in open(skill, encoding="utf-8"):
        if line.startswith("name:"):
            declared = line.split(":", 1)[1].strip()
            break
        if not line.strip():
            continue
    scripts = sorted(os.listdir(os.path.join(assets, name, "scripts"))) \
        if os.path.isdir(os.path.join(assets, name, "scripts")) else []
    print(f"skill {name}: frontmatter name={declared!r} | scripts={scripts}")
    if declared != name:
        problems.append(f"skill directory {name} != frontmatter name {declared!r}")

with open(os.path.join(root, "cordis.patch.yml"), encoding="utf-8") as handle:
    patch_text = handle.read()
if manifest["name"] not in patch_text:
    problems.append("patch does not name the package")

print("\nRESULT:", "OK" if not problems else "PROBLEMS")
for problem in problems:
    print("-", problem)
sys.exit(1 if problems else 0)
