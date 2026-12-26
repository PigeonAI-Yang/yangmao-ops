import os
"""Sync the canonical miejiang chassis into every template directory.

The chassis (dotted desktop, terminal window, masthead CSS, brand fonts) is
frozen by owner ruling 2026-12-06. video/templates/miejiang-chassis/ is the
single source of truth; files inside each template are distribution copies.

Usage:
  python tools/daily-video/sync_chassis.py            # apply sync to all templates
  python tools/daily-video/sync_chassis.py --check    # verify only, nonzero exit on drift

What it does per template:
  1. copies chassis.css -> daily-masthead.css (masthead-family templates)
  2. copies brand-bar.html -> compositions/masthead.html, patching data-duration
     to the template's own anim duration
  3. copies terminal-chrome.html -> compositions/terminal.html (terminal-family)
     with the same duration patch
  4. installs canonical font files assets/fonts/Yangmao{Display,Terminal,Body}.ttf
     and rewrites @font-face urls in the template's own css to the canonical names
  5. removes stale UUID-named duplicates of those three fonts
Never touches content-layer files (template css, body compositions, TEMPLATE.md).
"""
import argparse
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(os.environ.get("YANGMAO_WORKSPACE", r"J:/PigeonYang/yangmao-workspace"))
BASE = ROOT / "video/templates/openmotion-projects"
CH = ROOT / "video/templates/miejiang-chassis"
SLOTS = ROOT / "video/templates/slots"

FONT_CANON = {
    "YangmaoDisplay": "YangmaoDisplay.ttf",
    "YangmaoTerminal": "YangmaoTerminal.ttf",
    "YangmaoBody": "YangmaoBody.ttf",
}
CANON_HASHES = {name: hashlib.sha256((CH / "assets" / "fonts" / fn).read_bytes()).hexdigest()
                for name, fn in FONT_CANON.items()}


def template_list():
    out = []
    for f in sorted(SLOTS.glob("*.json")):
        if f.stem == "index":
            continue
        d = json.loads(f.read_text(encoding="utf-8"))
        src = d.get("source_dir", "")
        if src:
            out.append((d["template"], ROOT / src, d.get("anim_seconds")))
    return out


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


def patch_duration(text, seconds):
    return re.sub(r'data-duration="[\d.]+"', f'data-duration="{seconds}"', text, count=1)


def sync_fonts(tdir, changes, report):
    fdir = tdir / "assets" / "fonts"
    fdir.mkdir(parents=True, exist_ok=True)
    for fam, fn in FONT_CANON.items():
        dst = fdir / fn
        src = CH / "assets" / "fonts" / fn
        if not dst.exists() or sha(dst) != sha(src):
            changes.append(f"font {fn} -> {tdir.name}")
            if not report:
                shutil.copy2(src, dst)
    # remove uuid-named duplicates whose content matches a canonical font
    for f in list(fdir.glob("*.ttf")):
        if f.name in FONT_CANON.values():
            continue
        try:
            h = sha(f)
        except OSError:
            continue
        if h in CANON_HASHES.values():
            changes.append(f"remove duplicate font {f.name} in {tdir.name}")
            if not report:
                f.unlink()


def rewrite_font_faces(tdir, changes, report):
    """Point every @font-face url in the template's own css at canonical names."""
    fam_pat = re.compile(r'(font-family:\s*["\']?(YangmaoDisplay|YangmaoTerminal|YangmaoBody)["\']?[^}]*?url\(["\']?)(assets/fonts/)[^"\')\s]+\.ttf', re.S)
    for css in tdir.glob("*.css"):
        src = css.read_text(encoding="utf-8")
        def sub(m):
            return m.group(1) + m.group(3) + FONT_CANON[m.group(2)]
        new = fam_pat.sub(sub, src)
        if new != src:
            changes.append(f"font-face urls canonicalized in {tdir.name}/{css.name}")
            if not report:
                css.write_text(new, encoding="utf-8")


def sync_file(canon_path, dst_path, changes, report, duration=None):
    src = canon_path.read_text(encoding="utf-8")
    if duration is not None:
        src = patch_duration(src, duration)
    if dst_path.exists():
        cur = dst_path.read_text(encoding="utf-8")
        if cur == src:
            return False
    changes.append(f"{canon_path.name} -> {dst_path.relative_to(BASE)}")
    if not report:
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        dst_path.write_text(src, encoding="utf-8")
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    changes = []
    missing = []
    for name, tdir, anim in template_list():
        if not tdir.exists():
            continue
        dur = anim if anim else 10.0
        idx_path = tdir / "index.html"
        idx_txt = idx_path.read_text(encoding="utf-8") if idx_path.exists() else ""
        refs_masthead = "compositions/masthead.html" in idx_txt
        refs_terminal = "compositions/terminal.html" in idx_txt
        # masthead family: only when the template actually references the masthead
        # composition (summary embeds the chassis inside its own compositions and
        # must not gain an orphan compositions/masthead.html).
        if (tdir / "daily-masthead.css").exists():
            sync_file(CH / "chassis.css", tdir / "daily-masthead.css", changes, args.check)
        if refs_masthead:
            sync_file(CH / "brand-bar.html", tdir / "compositions" / "masthead.html", changes, args.check, duration=dur)
        # terminal-chrome family
        if refs_terminal or (tdir / "compositions" / "terminal.html").exists():
            sync_file(CH / "terminal-chrome.html", tdir / "compositions" / "terminal.html", changes, args.check, duration=dur)
        sync_fonts(tdir, changes, args.check)
        rewrite_font_faces(tdir, changes, args.check)
    if changes:
        print(("DRIFT " if args.check else "SYNCED ") + f"{len(changes)} item(s):")
        for c in changes:
            print("  ", c)
        sys.exit(1 if args.check else 0)
    print("chassis in sync" if args.check else "already in sync")

if __name__ == "__main__":
    main()
