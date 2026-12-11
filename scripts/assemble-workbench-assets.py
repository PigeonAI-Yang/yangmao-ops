"""Assemble the versioned 8774 asset layout from a fresh Vite build."""
import argparse
import hashlib
import json
import re
from pathlib import Path

def digest(data):
    return hashlib.sha256(data).hexdigest()

def main(raw, dest):
    css_rule = json.loads(Path(__file__).with_name("workbench-release-style.json").read_text("utf-8"))
    entry = (raw / "index.html").read_bytes()
    out = {}
    for ext in ("js", "css", "svg"):
        names = re.findall(rb"/assets/([A-Za-z0-9_.-]+\." + ext.encode() + rb')["\']', entry)
        if len(names) != 1:
            raise ValueError(f"Expected exactly one {ext} asset")
        name = names[0].decode()
        data = (raw / "assets" / name).read_bytes()
        if ext == "css":
            if digest(data) != css_rule["base_css_sha256"]:
                raise ValueError("Vite CSS changed: review the existing release-only CSS adjustments")
            rules = data.split(b"}")
            for start, end, fragments in reversed(css_rule.get("css_edits", [])):
                rules[start:end] = [v.encode() for v in fragments]
            data = b"}".join(rules)
            for fragment in css_rule.get("css_append", []):
                data += b"\n" + fragment.strip().encode() + b"}"
            if digest(data) != css_rule["css_sha256"]:
                raise ValueError("Unexpected release CSS")
        final = name if ext == "svg" else f"index-{digest(data)[:16]}.{ext}"
        entry = entry.replace(names[0], final.encode())
        out["assets/" + final] = data
    out["index.html"] = entry
    dest.mkdir(exist_ok=False, parents=True)
    (dest / "assets").mkdir()
    for name, data in out.items():
        (dest / name).write_bytes(data)
        print(digest(data), name)

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("vite_output", type=Path)
    parser.add_argument("new_output_directory", type=Path)
    args = parser.parse_args()
    main(args.vite_output, args.new_output_directory)
