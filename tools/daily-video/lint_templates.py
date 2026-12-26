import os
"""Template hygiene lint: content layers must not bring their own backdrop.

Owner ruling 2026-12-06: the terminal window interior, dotted desktop and
brand chrome are frozen design. A template's content composition may place
cards, text, images and characters, but must not paint its own full-bleed
background (colored wash, dot matrix, floor band, perforated paper). When a
content layer is transparent the frozen chassis shows through; when it paints
a private backdrop the frame turns yellow/cluttered and drifts from the
accepted masters.

Accepted legacy usage is whitelisted per template+file: quota's quota props
and the summary opening/paper-wipe transitions were reviewed as one-off art
and stay as-is. New templates get no exemptions.

Usage:
  python tools/daily-video/lint_templates.py           # lint all catalog templates
  python tools/daily-video/lint_templates.py --names miejiang-evidence ...
Exit 1 on any violation, 0 when clean. Runs inside build_slot_catalogs.py and
as part of template acceptance.
"""
import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(os.environ.get("YANGMAO_WORKSPACE", r"J:/PigeonYang/yangmao-workspace"))
BASE = ROOT / "video/templates/openmotion-projects"
SLOTS = ROOT / "video/templates/slots"

# Decorative layer class names that were copied out of miejiang-quota's demo.
# These are props of one specific scene, not reusable design.
BANNED_CLASSES = ["paper-field", "console-floor", "floor-dots", "perforation", "studio-surface"]

# composition files that form the frozen chassis itself are never linted
CHASSIS_FILES = {"masthead.html", "terminal.html", "brand-bar.html"}

# Accepted legacy exemptions (template, composition file, what is allowed).
# Everything not listed here is held to the new-template standard.
WHITELIST = {
    ("miejiang-quota", "quota-chassis.html"): {"classes", "fullbleed"},
    ("miejiang-summary", "opening-animation.html"): {"fullbleed"},
    ("miejiang-summary", "summary-to-body.html"): {"fullbleed"},
}


def catalog_templates():
    out = []
    for f in sorted(SLOTS.glob("*.json")):
        if f.stem == "index":
            continue
        d = json.loads(f.read_text(encoding="utf-8"))
        if d.get("source_dir"):
            out.append(d["template"])
    return out


def lint_file(template, comp_path):
    """Return list of violation strings for one composition file."""
    if comp_path.name in CHASSIS_FILES:
        return []
    src = comp_path.read_text(encoding="utf-8-sig", errors="ignore")
    exempt = WHITELIST.get((template, comp_path.name), set())
    problems = []
    # rule 1: banned decorative class names in the DOM
    if "classes" not in exempt:
        for cls in BANNED_CLASSES:
            if re.search(rf'class="[^"]*\b{re.escape(cls)}\b', src):
                problems.append(f"{template}/{comp_path.name}: banned decorative layer .{cls} in DOM")
    # rule 2: full-bleed absolute layer painting a background wash or dot matrix
    if "fullbleed" not in exempt:
        for style in re.findall(r"<style>(.*?)</style>", src, re.S):
            for sel, body in re.findall(r"([^{}]+)\{([^{}]+)\}", style):
                abs_full = "position:absolute" in body and re.search(r"inset\s*:\s*0", body)
                paints = "radial-gradient" in body or re.search(r"background\s*:\s*#", body) or "linear-gradient" in body
                if abs_full and paints:
                    problems.append(
                        f"{template}/{comp_path.name}: full-bleed background layer {sel.strip()[:40]!r} "
                        "(content must sit on the frozen terminal interior)"
                    )
    return problems


def lint_template(template):
    tdir = BASE / template
    problems = []
    cdir = tdir / "compositions"
    if not cdir.exists():
        return problems
    for comp in sorted(cdir.glob("*.html")):
        problems.extend(lint_file(template, comp))
    return problems


def lint_layout_discipline(tdir):
    """Copy-column margins in slot compositions must reference the design
    baseline gap tokens, never raw pixels/em: layout geometry is frozen and
    content-independent. See video/templates/DESIGN-BASELINE.md."""
    problems = []
    comp_dir = tdir / "compositions"
    if not comp_dir.exists():
        return problems
    for comp in sorted(comp_dir.glob("*.html")):
        src = comp.read_text(encoding="utf-8")
        if "font-size:10px" not in src or "flex-direction:column" not in src:
            continue  # not an autofit slot composition
        # ppt wrap templates (12-09 remediation): vertical fill is tier-scaled
        # content typography, so text-flow rhythm margins in em are content-layer
        # and legitimate; LAYOUT margins (figzone, content, meta) must still use
        # var(--gap-*) tokens. Skip the legacy copy-column margin sweep for them
        # and enforce ppt structural invariants instead.
        if "data-wrap-autofit" in src:
            for sel, body in re.findall(r"([^{}]+)\{([^{}]+)\}", re.search(r"<style>(.*?)</style>", src, re.S).group(1)):
                sel_s = sel.strip()
                if sel_s.startswith(".ppt-figzone") or sel_s.startswith(".ppt-content") or sel_s.startswith(".ppt-meta"):
                    for mm in re.finditer(r"margin(?:-top)?:\s*([^;}{]+)", body):
                        value = mm.group(1).strip()
                        if "var(--gap-" in value or value == "auto" or re.fullmatch(r"(?:0|auto)(\s+(?:0|auto))*", value):
                            continue
                        if re.match(r"^[0-9.]+(?:px|em|rem)", value):
                            problems.append(f"{tdir.name}/{comp.name}: raw layout margin '{value}' in {sel_s} (use var(--gap-*) tokens)")
            meta_m = re.search(r"\.ppt-meta\{([^}]*)\}", src)
            if meta_m and "position:absolute" in meta_m.group(1):
                problems.append(f"{tdir.name}/{comp.name}: .ppt-meta must never be absolutely positioned (12-09 remediation)")
            continue
        style_m = re.search(r"<style>(.*?)</style>", src, re.S)
        if not style_m:
            continue
        for m in re.finditer(r"margin(?:-top)?:\s*([^;}{]+)", style_m.group(1)):
            value = m.group(1).strip()
            if "var(--gap-" in value:
                continue
            # zero resets are not spacing decisions (UA margin normalization);
            # the rule targets invented spacing values, per DESIGN-BASELINE.md
            if re.fullmatch(r"0(?:\s+0)*", value):
                continue
            if re.match(r"^(?:[0-9.]+(?:px|em|rem)|0)(?:\s+(?:[0-9.]+(?:px|em|rem)|0))*$", value):
                problems.append(f"{tdir.name}/{comp.name}: raw margin '{value}' in copy column (use var(--gap-*) tokens)")
    # type-scale discipline: em font sizes in copy column must land on the canonical scale
    SCALE = {"2.7", "3.3", "3.4", "5.2", "6.4", "15", "2.5"}
    for comp in sorted(tdir.glob("compositions/*.html")):
        s = comp.read_text(encoding="utf-8")
        for m in re.finditer(r"font-size:\s*([\d.]+)em", s):
            ctx = s[max(0, m.start()-120):m.start()+20]
            sel = ctx.rsplit("}", 1)[-1].strip()[:60]
            if "::before" in sel or "::after" in sel:
                continue  # pseudo-element glyph scaling is relative to parent, not a scale role
            v = m.group(1).rstrip("0").rstrip(".") if "." in m.group(1) else m.group(1)
            if m.group(1) not in SCALE and v not in SCALE:
                problems.append(f"{tdir.name}/{comp.name}: font-size {m.group(1)}em off type scale {sorted(SCALE, key=float)} ({sel})")
    return problems


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--names", nargs="*", default=None)
    args = ap.parse_args()
    names = args.names or catalog_templates()
    all_problems = []
    for name in names:
        all_problems.extend(lint_template(name))
        all_problems.extend(lint_layout_discipline(BASE / name))
    if all_problems:
        print("TEMPLATE HYGIENE VIOLATIONS:")
        for p in all_problems:
            print("  ", p)
        sys.exit(1)
    print(f"template hygiene clean ({len(names)} templates)")


if __name__ == "__main__":
    main()
