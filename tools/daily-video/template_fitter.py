import os
"""Parameterised template fitter for OpenMotion daily episodes.

Fills a slot-catalogued template with episode content deterministically:
text goes into data-var-text slots, media files replace sample assets, every
composition id is namespaced so several instances can coexist in one episode.
Validation happens before anything is written: unknown keys, missing required
slots and over-capacity text are reported with measured widths, so an AI
operator learns about a fit problem in milliseconds instead of after a
30-minute render.

Usage:
    python tools/daily-video/template_fitter.py <template> <content.json> --out <project-or-dir> [--id-prefix myshot]

content.json shape:
    {"slots": {"title": "新人积分怎么领？", ...},
     "media": {"billing.html:claim-ticket-img": "path/or/url.png"},   # optional
     "text_policy": "error" | "warn" | "truncate"}                    # default error

Output: instantiated compositions + fit-report.json under --out.
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

from bs4 import BeautifulSoup, NavigableString

ROOT = Path(os.environ.get("YANGMAO_WORKSPACE", r"J:/PigeonYang/yangmao-workspace"))
TEMPLATES = ROOT / "video/templates/openmotion-projects"
SLOTS = ROOT / "video/templates/slots"


def derive_highlight(rect, image_size, padding=(24, 14)):
    """Pixel rect -> normalized highlight coords with padding, deterministic.
    rect: (x, y, w, h) in source image pixels. image_size: (width, height).
    Returns [x, y, w, h] normalized floats. Raises on impossible input."""
    iw, ih = image_size
    x, y, w, h = rect
    px, py = padding
    x0 = max(0.0, x - px); y0 = max(0.0, y - py)
    x1 = min(float(iw), x + w + px); y1 = min(float(ih), y + h + py)
    if x1 <= x0 or y1 <= y0:
        raise ValueError(f"highlight rect empty after padding: {rect}")
    return [round(x0 / iw, 4), round(y0 / ih, 4), round((x1 - x0) / iw, 4), round((y1 - y0) / ih, 4)]


def validate_highlight_roundtrip(norm, rect, image_size, padding=(24, 14), tolerance=2.0):
    """Denormalize coords back to pixels; must reconstruct the padded rect.
    Catches arithmetic corruption between derivation and consumption."""
    iw, ih = image_size
    x, y, w, h = rect
    px, py = padding
    exp_x0 = max(0.0, x - px); exp_y0 = max(0.0, y - py)
    exp_x1 = min(float(iw), x + w + px); exp_y1 = min(float(ih), y + h + py)
    got = (norm[0] * iw, norm[1] * ih, (norm[0] + norm[2]) * iw, (norm[1] + norm[3]) * ih)
    exp = (exp_x0, exp_y0, exp_x1, exp_y1)
    errs = [abs(g - e) for g, e in zip(got, exp)]
    return all(e <= tolerance for e in errs), dict(zip(["x0", "y0", "x1", "y1"], errs))



def image_size(path):
    """Read pixel dimensions of a local image without third-party deps.
    Supports PNG/JPEG/GIF/BMP/WebP. Returns (w, h) or None."""
    try:
        with open(path, "rb") as fh:
            head = fh.read(32)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                import struct
                return struct.unpack(">II", head[16:24])
            if head[:2] == b"\xff\xd8":
                fh.seek(2)
                while True:
                    marker_start = fh.read(1)
                    if not marker_start:
                        return None
                    if marker_start != b"\xff":
                        continue
                    marker = fh.read(1)
                    while marker == b"\xff":
                        marker = fh.read(1)
                    if marker in (b"\xd8", b"\x01") or b"\xd0" <= marker <= b"\xd7":
                        continue
                    seg_len = int.from_bytes(fh.read(2), "big")
                    if marker in (b"\xc0", b"\xc1", b"\xc2", b"\xc3", b"\xc5", b"\xc6", b"\xc7", b"\xc9", b"\xca", b"\xcb", b"\xcd", b"\xce", b"\xcf"):
                        fh.read(1)
                        h = int.from_bytes(fh.read(2), "big")
                        w = int.from_bytes(fh.read(2), "big")
                        return (w, h)
                    fh.seek(seg_len - 2, 1)
            if head[:6] in (b"GIF87a", b"GIF89a"):
                return (int.from_bytes(head[6:8], "little"), int.from_bytes(head[8:10], "little"))
            if head[:2] == b"BM":
                return (int.from_bytes(head[18:22], "little"), abs(int.from_bytes(head[22:26], "little", signed=True)))
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                fmt = head[12:16]
                if fmt == b"VP8 ":
                    fh.seek(26)
                    w = int.from_bytes(fh.read(2), "little") & 0x3FFF
                    h = int.from_bytes(fh.read(2), "little") & 0x3FFF
                    return (w, h)
                if fmt == b"VP8L":
                    fh.seek(21)
                    bits = int.from_bytes(fh.read(4), "little")
                    return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
                if fmt == b"VP8X":
                    fh.seek(24)
                    w = int.from_bytes(fh.read(3), "little") + 1
                    h = int.from_bytes(fh.read(3), "little") + 1
                    return (w, h)
    except Exception:
        return None
    return None


def fit_box_attrs(el):
    """Walk up from an img to find a data-fit-box="WxH" ancestor; return (w, h) ints or None."""
    node = el.parent
    while node is not None:
        spec = node.get("data-fit-box") if hasattr(node, "get") else None
        if spec:
            try:
                wspec, hspec = spec.lower().split("x")
                return int(wspec), int(hspec)
            except Exception:
                return None
        node = getattr(node, "parent", None)
    return None


def width_units(text):
    w = 0.0
    for ch in text:
        o = ord(ch)
        if o >= 0x2E80 or 0xFF01 <= o <= 0xFF5E or ch == "　":
            w += 1.0
        elif ch == " ":
            w += 0.3
        else:
            w += 0.55
    return w


def font_text_width(text, font_path, px):
    """Deterministic input-side glyph width measurement with Pillow."""
    from PIL import ImageFont
    font = ImageFont.truetype(str(font_path), px)
    return font.getlength(text)


def load_catalog(template):
    path = SLOTS / f"{template}.json"
    if not path.exists():
        raise SystemExit(f"no slot catalog: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def prefix_ids(html_src, prefix, comp_names):
    """namespace composition ids and timeline keys so instances can coexist"""
    for comp in comp_names:
        stem = comp[:-5] if comp.endswith(".html") else comp
        # find root ids inside composition files: id="X" where X matches section id at top
    return html_src


def patch_variables_schema(html_src, spec_slots):
    import html as html_mod
    m = re.search(r"data-composition-variables=\'([^\']+)\'", html_src)
    if not m:
        return html_src
    try:
        vars_ = json.loads(m.group(1))
    except Exception:
        return html_src
    changed = False
    for var in vars_:
        if var.get("id") in spec_slots:
            var["default"] = str(spec_slots[var["id"]])
            changed = True
    if changed:
        encoded = json.dumps(vars_, ensure_ascii=False).replace("'", "&#39;")
        html_src = html_src[:m.start(1)] + encoded + html_src[m.end(1):]
    return html_src


def stage_media(target, template, outdir):
    """Copy a local media file into the project assets tree and return the
    path to reference from compositions. External URLs pass through as-is.
    HyperFrames bundles relative asset paths only, so a bare absolute Windows
    path in an img src never renders."""
    if re.match(r"^https?://", str(target)):
        return str(target)
    src = Path(target)
    if not src.exists():
        return str(target)
    media_dir = outdir / "assets" / template / "media"
    media_dir.mkdir(parents=True, exist_ok=True)
    dst = media_dir / src.name
    if not dst.exists() or dst.stat().st_size != src.stat().st_size:
        shutil.copy2(src, dst)
    return f"assets/{template}/media/{src.name}"


AUTOFIT_MARK = re.compile(r"font-size:\s*10px")


def is_autofit_composition(html_src):
    """A composition opts into measured autofit when it has a fixed-height
    flex copy column with font-size:10px and px-capped slot boxes. Such
    compositions bypass the old proportional capacity gate: their truth is
    measured typography, not example ratios."""
    style_m = re.search(r"<style>(.*?)</style>", html_src, re.S)
    if not style_m:
        return False
    if "data-wrap-autofit" in html_src:
        return True
    css = style_m.group(1)
    return bool(AUTOFIT_MARK.search(css)) and "flex-direction:column" in css


def bake_autofit_scale(comp_path, scale):
    """Bake the measured body typography into the fill rule of a filled
    composition file. For wrap-tier templates (.ppt-bullets/.ppt-body) the
    scale is relative to the 38px tier base; legacy copy-column templates
    keep the font-size:10px root scaling."""
    html_src = comp_path.read_text(encoding="utf-8")
    px = round(38 * scale, 1)
    changed = False
    def _bump(mm):
        nonlocal changed
        changed = True
        return mm.group(1) + str(px).rstrip("0").rstrip(".") + "px"
    html_src, n = re.subn(r"((?:\.ppt-bullets|\.ppt-body)[^}]*?font-size:)\d+(?:\.\d+)?px", _bump, html_src)
    if n:
        comp_path.write_text(html_src, encoding="utf-8")
        return True
    # wrap templates without body copy (ppt-big): nothing scales - headline and
    # kicker sizes are rhythm-frozen, never touch the root font-size.
    if "data-wrap-autofit" in html_src:
        return False
    m = re.search(r"font-size:\s*10px", html_src)
    if not m:
        return False
    new_rule = f"font-size:{round(10 * scale, 2)}px"
    html_src = html_src[:m.start()] + new_rule + html_src[m.end():]
    comp_path.write_text(html_src, encoding="utf-8")
    return True


def content_zoom_moves_planned(media_map, key):
    """Placeholder-free predicate: the fitter validates moves later in main();
    the legibility note only annotates the log, so the conservative default is
    to always annotate - the assembly gate reads moves directly."""
    return False


def fill_composition(html_src, comp_name, spec_slots, media_map, report, template, policy, highlight_regions=None, outdir=None):
    html_src = patch_variables_schema(html_src, spec_slots)
    soup = BeautifulSoup(html_src, "html.parser")
    filled, missing, over, unknown = [], [], [], []
    used = set()
    # zoom-aware image budget (2026-12-10 T2 remediation): shots carrying a
    # zoom-in move on the screenshot render their dense image LARGER on the
    # layout plane, because the camera guarantee (region x scale) carries
    # legibility. Without this the baked width caps at the CSS maxes and dense
    # screenshots arrive under-sized no matter how well the zoom is planned.
    zoom_keys = set()
    for mv in (fill_composition.zoom_moves or []):
        if mv.get("type") == "zoom-in" and mv.get("media"):
            zoom_keys.add(str(mv["media"]).split(":", 1)[-1])
    for el in soup.find_all(attrs={"data-var-text": True}):
        key = el["data-var-text"]
        report["template_keys"].add(key)
        if key not in spec_slots:
            missing.append(key)
            continue
        value = str(spec_slots[key])
        used.add(key)
        w = width_units(value)
        # capacity check comes from the report table passed in (slot spec)
        cap = None if is_autofit_composition(html_src) else report["cap_lookup"].get((comp_name, key))
        if cap:
            soft, hard, base = cap
            ratio = w / base if base else 1
            if w > hard:
                if policy == "error":
                    over.append({"comp": comp_name, "key": key, "width": round(w, 1), "cap_hard": hard, "example_base": base})
                    continue
                if policy == "truncate":
                    while width_units(value) > hard and len(value) > 1:
                        value = value[:-1]
                    value = value.rstrip() + "…"
            elif w > soft:
                over.append({"comp": comp_name, "key": key, "width": round(w, 1), "cap_soft": soft, "severity": "soft", "example_base": base})
        el.clear()
        el.append(NavigableString(value))
        filled.append({"comp": comp_name, "key": key, "width": round(w, 1)})
    # kicker deterministic shrink (input-side, 12-09 layout law):
    # nowrap badge never moves; over-wide text shrinks via Pillow measurement.
    tpl_root = None
    if template:
        cand = Path(template)
        if not cand.is_absolute():
            cand = Path(__file__).resolve().parents[2] / "video" / "templates" / "openmotion-projects" / str(template)
        if cand.is_dir():
            tpl_root = cand
    fonts_dir = tpl_root / "assets" / "fonts" if tpl_root else None
    body_font = (fonts_dir / "YangmaoBody.ttf") if fonts_dir else None
    for el in soup.find_all("span", class_="ppt-kicker"):
        text_now = el.get_text()
        if not text_now or not body_font or not body_font.exists():
            continue
        KICK_PX, KICK_PAD, KICK_MAX = 27, 40, 400.0
        w = font_text_width(text_now, body_font, KICK_PX) + KICK_PAD
        if w > KICK_MAX:
            scaled = max(round(KICK_PX * KICK_MAX / w), 12)
            el["style"] = (el.get("style", "") + f";font-size:{scaled}px").lstrip(";")

    # headline deterministic shrink (owner ruling 2026-12-09: a title is never
    # truncated with an ellipsis; it shrinks until it fits one line). The h1
    # must stay on the kicker line, so its width budget is the headrow width
    # minus the measured kicker width and gap. Input-side Pillow measurement,
    # no runtime guessing.
    hfont = fonts_dir / "YangmaoDisplay.ttf" if fonts_dir else None
    for h1 in soup.find_all("h1", class_="ppt-h1"):
        text_now = h1.get_text()
        if not text_now or not hfont or not hfont.exists():
            continue
        kicker_el = h1.parent.find("span", class_="ppt-kicker") if h1.parent else None
        kicker_w = 0.0
        if kicker_el is not None and body_font and body_font.exists():
            ktxt = kicker_el.get_text() or ""
            kfs = kicker_el.get("style", "")
            km = re.search(r"font-size:(\d+(?:\.\d+)?)px", kfs)
            kpx = float(km.group(1)) if km else 27.0
            kicker_w = font_text_width(ktxt, body_font, kpx) + 40 + 6 + 28 if ktxt else 0.0
            # 40 horizontal padding, 6 border+shadow allowance, 28 headrow gap
        HEAD_MAX, HEAD_MIN = 64.0, 36.0
        budget = 1700.0 - kicker_w
        need = font_text_width(text_now, hfont, HEAD_MAX)
        if need > budget and need > 0:
            # Browser weight-900 synthesis widens strokes beyond Pillow metrics
            # (measured ~1.6% on 12-10 T2 f5); deterministic 4% safety factor
            # keeps the one-line guarantee honest without runtime measurement.
            scaled = HEAD_MAX * budget / (need * 1.04)
            if scaled < HEAD_MIN:
                report.setdefault("headline_rejects", []).append({
                    "text": text_now, "need_at_min": round(font_text_width(text_now, hfont, HEAD_MIN), 1),
                    "budget": round(budget, 1)})
                scaled = HEAD_MIN
            scaled = round(max(scaled, 24.0) / 10.0, 2)
            h1["style"] = (h1.get("style", "") + f";font-size:{scaled}em").lstrip(";")

    # Orphan-dot guard (2026-12-10 T2): empty bullet slots rendered as bare
    # black dots in owner review. An li left with no text after filling is
    # removed entirely; CSS li:empty{display:none} in the template is the
    # second layer.
    for ul in soup.find_all("ul", class_="ppt-bullets"):
        for li in list(ul.find_all("li")):
            if not li.get_text(strip=True):
                li.extract()

    # Native OpenMotion image slots use data-var-src. The fitter replaces the
    # sample src while preserving the binding so the runtime can also fill it.
    staged_images = {}
    for el in soup.find_all(attrs={"data-var-src": True}):
        key = el["data-var-src"]
        report.setdefault("image_keys", set()).add(key)
        target = media_map.get(f"{comp_name}:{key}", media_map.get(key))
        if target:
            staged = stage_media(target, template, outdir) if outdir else str(target)
            el["src"] = staged
            staged_images[key] = staged
            used.add(key)
            # PPT hug-fit: when the image lives inside a data-fit-box frame,
            # size it deterministically from the source pixels so the frame
            # hugs the image at its largest box-fitting size. No runtime
            # measuring, no cropping, aspect ratio preserved.
            box = fit_box_attrs(el)
            dims = None if re.match(r"^https?://", str(target)) else image_size(target)
            if box and dims:
                bw, bh = box
                iw, ih = dims
                # adaptive fit-box (12-09 layout law: image gets priority, no fixed
                # one-size box). For float-layout templates the frame may declare
                # data-fit-adaptive="wideWxH/midWxH/tallWxH"; the box is then picked
                # from the image's own aspect ratio so wide images stay readable
                # instead of collapsing into the square default.
                node = el.parent
                adaptive = None
                while node is not None and adaptive is None:
                    adaptive = node.get("data-fit-adaptive") if hasattr(node, "get") else None
                    node = getattr(node, "parent", None)
                if adaptive:
                    try:
                        parts = {}
                        for chunk in adaptive.split("/"):
                            dimspec = chunk.strip().lower()
                            wsp, hsp = dimspec.split("x")
                            parts[len(parts)] = (int(wsp), int(hsp))
                        if len(parts) == 3:
                            wide_b, mid_b, tall_b = parts[0], parts[1], parts[2]
                            ar = iw / ih
                            bw, bh = wide_b if ar >= 1.35 else (tall_b if ar < 0.85 else mid_b)
                    except Exception:
                        pass
                scale = min(bw / iw, bh / ih)
                fw = max(1, round(iw * scale))
                fh2 = max(1, round(ih * scale))
                el["style"] = (el.get("style", "") + f";width:{fw}px;height:{fh2}px;max-width:none;max-height:none").lstrip(";")
            log_entry = {
                "comp": comp_name, "key": key,
                "box": list(box) if box else None,
                "image": list(dims) if dims else None}
            # legibility truth (owner ruling 2026-12-09): dense information
            # images must render close to their capture scale. When the baked
            # width drops below 65% of the source pixels the static frame
            # cannot carry the information - the storyboard must declare
            # zoom-in moves or the shot is under-planned. Logged as data so
            # the assembly gate can reject.
            if box and dims:
                log_entry["display_ratio"] = round(fw / iw, 3)
                if fw / iw < 0.65 and key not in zoom_keys:
                    log_entry["legibility"] = "dense-check: display ratio %.2f below 0.65, zoom-in moves required" % (fw / iw)
            report.setdefault("fit_log", []).append(log_entry)
            # meta hug-width bake (input-side deterministic, 12-09 layout law):
            # cap source-line width at baked image width so the float container
            # hugging the image is never stretched off-center by long text.
            if box and dims:
                meta_el = soup.find(attrs={"data-var-text": "sourceLine"})
                if meta_el is not None:
                    cap_w = fw + 6  # fig frame border 3px each side
                    meta_el["style"] = f"max-width:{cap_w}px"
        elif not el.get("src"):
            missing.append(key)
    # The rendering engine hydrates image slots from the composition schema's
    # variable defaults, overriding the baked src attribute. The schema must
    # carry the staged media path or the runtime paints the placeholder again.
    if staged_images:
        schema_host = soup.find(attrs={"data-composition-variables": True})
        if schema_host:
            try:
                vars_ = json.loads(schema_host["data-composition-variables"])
                touched = False
                for var in vars_:
                    if var.get("id") in staged_images and var.get("type") == "image":
                        var["default"] = staged_images[var["id"]]
                        touched = True
                if touched:
                    schema_host["data-composition-variables"] = json.dumps(vars_, ensure_ascii=False)
            except Exception:
                pass
    # Optional normalized highlight enhancement layer. It is intentionally
    # independent of image composition: missing coordinates leave the card
    # complete, while supplied coordinates become CSS variables for the frame.
    for el in soup.find_all(attrs={"data-highlight-var": True}):
        key = el["data-highlight-var"]
        region = (highlight_regions or {}).get(key)
        if isinstance(region, (list, tuple)) and len(region) == 4:
            x, y, w, h = [float(v) for v in region]
            if 0 <= x <= 1 and 0 <= y <= 1 and 0 < w <= 1 and 0 < h <= 1 and x + w <= 1 and y + h <= 1:
                # CSS custom properties inherit DOWN, never up: the zoom layer
                # reading these vars must receive them on itself or an ancestor.
                zl = el.find_parent(class_="zoom-layer")
                host = zl if zl else el
                style = host.get("style", "")
                style += f";--highlight-x:{x};--highlight-y:{y};--highlight-w:{w};--highlight-h:{h}"
                # takeover magnification derived from the evidence size: the
                # target region should fill ~70% of screen width (or ~55% of
                # height, whichever binds), never below 1.3x nor beyond 4x.
                # magnification serves legibility of the evidence, not fit of the
                # region: the region height should become at least ~8.5% of the
                # screen so its text reads comfortably. Width-fit is only a cap
                # against extreme cropping; short wide rows may crop horizontally
                # because the crop centers on the region and text usually will too.
                zoom = max(1.3, min(4.0, min(0.7 / w, 0.55 / h)))
                floor = min(0.085 / h, 4.0)
                zoom = max(zoom, floor)
                style += f";--takeover-zoom:{zoom:.3f}"
                # CSS calc() cannot multiply two custom-property numbers, so the
                # centering translation is precomputed in pixels against the
                # full-bleed frame (1920x1080) at fill time.
                tx = 960 - (x + w / 2) * 1920
                ty = 540 - (y + h / 2) * 1080
                style += f";--takeover-tx:{tx:.1f}px;--takeover-ty:{ty:.1f}px"
                # transform-origin center of the region, as percentages of the layer
                style += f";--takeover-ox:{(x + w / 2) * 100:.2f}%;--takeover-oy:{(y + h / 2) * 100:.2f}%"
                host["style"] = style
                # full-width evidence reads as a row, not a region: a rectangle
                # around it looks like a scanline. Switch to horizontal guides
                # (top+bottom only) once the span covers most of the image width.
                if w >= 0.75:
                    el["style"] = (el.get("style", "") + ";border-left:none;border-right:none;border-radius:0")
    # media replacement: swap <img src> or css url() when a media mapping targets this composition
    for ident, path in media_map.items():
        if not ident.startswith(comp_name + ":"):
            continue
        target = ident.split(":", 1)[1]
        el = soup.find(id=target)
        if el and el.name == "img":
            el["src"] = path
        else:
            # fall back: replace any img whose src basename matches target
            for img in soup.find_all("img"):
                if img.get("src") and target in img["src"]:
                    img["src"] = path
    return str(soup), filled, missing, over, unknown, used


def build_cap_lookup(catalog):
    lookup = {}
    for comp, centry in catalog["compositions"].items():
        for slot in centry["text_slots"]:
            lookup[(comp, slot["key"])] = (slot["cap_soft"], slot["cap_hard"], slot["example_width"])
    return lookup


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("template")
    ap.add_argument("content")
    ap.add_argument("--out", required=True)
    ap.add_argument("--id-prefix", default=None)
    ap.add_argument("--policy", default="error", choices=["error", "warn", "truncate"])
    ap.add_argument("--project", action="store_true",
                    help="emit a renderable shot project: copies index/css/assets and keeps composition ids un-namespaced (single-instance shots)")
    ap.add_argument("--namespace", action="store_true",
                    help="namespace composition ids with --id-prefix (for embedding several instances in one page; requires mount rewrites)")
    args = ap.parse_args()

    # Chassis gate: the frozen chassis (dotted desktop, terminal window, brand
    # bar, fonts) must match video/templates/miejiang-chassis exactly before
    # any template is filled. Owner ruling 2026-12-06. Run
    # tools/daily-video/sync_chassis.py to repair drift.
    drift = subprocess.run(
        [sys.executable, "-X", "utf8", str(Path(__file__).with_name("sync_chassis.py")), "--check"],
        capture_output=True, text=True, encoding="utf-8",
    )
    if drift.returncode != 0:
        sys.exit("template_fitter: chassis drift, run tools/daily-video/sync_chassis.py first\n" + (drift.stdout or ""))

    # Hygiene gate: content layers may not paint their own full-bleed backdrop
    # (owner ruling 2026-12-06). Legacy exemptions live in lint_templates.py.
    hygiene = subprocess.run(
        [sys.executable, "-X", "utf8", str(Path(__file__).with_name("lint_templates.py")), "--names", args.template],
        capture_output=True, text=True, encoding="utf-8",
    )
    if hygiene.returncode != 0:
        sys.exit("template_fitter: template hygiene violation\n" + (hygiene.stdout or ""))

    catalog = load_catalog(args.template)
    content = json.loads(Path(args.content).read_text(encoding="utf-8"))
    spec_slots = content.get("slots", {})
    highlight_regions = {}
    for hkey, hval in content.get("highlights", {}).items():
        if isinstance(hval, dict) and "rect" in hval:
            # structured pixel spec: derive normalized coords deterministically
            # and validate the roundtrip before trusting them. Arithmetic never
            # passes through a human (or model) brain.
            rect = tuple(float(v) for v in hval["rect"])
            image = tuple(float(v) for v in hval.get("image", (1920, 1200)))
            padding = tuple(float(v) for v in hval.get("padding", (24, 14)))
            norm = derive_highlight(rect, image, padding)
            ok, errs = validate_highlight_roundtrip(norm, rect, image, padding)
            if not ok:
                raise SystemExit(f"highlight '{hkey}': roundtrip validation failed {errs} - coords corrupted, refusing input")
            highlight_regions[hkey] = norm
        elif isinstance(hval, (list, tuple)) and len(hval) == 4:
            # legacy normalized input: accepted but cannot be verified without
            # a pixel source of truth.
            highlight_regions[hkey] = [float(v) for v in hval]
        else:
            raise SystemExit(f"highlight '{hkey}': unrecognised spec {hval!r}")
    media_map = content.get("media", {})
    policy = content.get("text_policy", args.policy)
    outdir = Path(args.out)
    comp_out = outdir / "compositions"
    comp_out.mkdir(parents=True, exist_ok=True)
    (outdir / "assets" / args.template).mkdir(parents=True, exist_ok=True)

    cap_lookup = build_cap_lookup(catalog)
    template_keys = set()
    used_keys = set()
    report = {"template": args.template, "cap_lookup": cap_lookup, "template_keys": template_keys}
    all_filled, all_missing, all_over, all_unknown = [], [], [], []

    tdir = TEMPLATES / args.template
    # copy assets tree as-is (small); media replacements swap paths inside html
    src_assets = tdir / "assets"
    if src_assets.exists():
        shutil.copytree(src_assets, outdir / "assets" / args.template, dirs_exist_ok=True)

    use_namespace = args.namespace and not args.project
    prefix = args.id_prefix or args.template
    # expose zoom moves to fill_composition for zoom-aware image budgets
    fill_composition.zoom_moves = content.get("moves", [])
    for comp_file in catalog["compositions"]:
        src_path = tdir / "compositions" / comp_file
        if not src_path.exists():
            print(f"WARN missing composition {comp_file}", flush=True)
            continue
        # Preserve frozen base compositions byte-for-byte in project mode.
        # Parsing them through BeautifulSoup would normalize whitespace and
        # attribute order, defeating the base-layer hash check.
        centry = catalog["compositions"].get(comp_file, {})
        if args.project and not centry.get("text_slots") and not centry.get("image_slots"):
            shutil.copy2(src_path, comp_out / comp_file)
            continue
        html_src = src_path.read_text(encoding="utf-8-sig")
        html_src = re.sub(r"(?<=[\x22\x27])assets/", f"assets/{args.template}/", html_src)
        # namespace composition ids: root section id and timeline key
        stem = comp_file[:-5]
        root_id_m = re.search(r'data-composition-id="([^"]+)"', html_src)
        root_id = root_id_m.group(1) if root_id_m else stem
        new_id = f"{prefix}-{root_id}"
        # namespace the root composition id, its element id and the timeline key
        if use_namespace:
            html_src = html_src.replace(f'data-composition-id="{root_id}"', f'data-composition-id="{new_id}"')
            html_src = html_src.replace(f'id="{root_id}"', f'id="{new_id}"', 1)
            html_src = html_src.replace(f"['{root_id}']", f"['{new_id}']").replace(f'["{root_id}"]', f'["{new_id}"]')
        else:
            new_id = root_id
        filled_html, filled, missing, over, unknown, used = fill_composition(
            html_src, comp_file, spec_slots, media_map, report, args.template, policy, highlight_regions, outdir=outdir)
        hard_errors = [o for o in over if o.get("severity") != "soft"]
        if hard_errors:
            for o in hard_errors:
                print(f"OVER-CAPACITY {o['comp']}:{o['key']} width {o['width']} > hard cap {o['cap_hard']} (example base {o['example_base']})", flush=True)
            print("fit aborted: shrink text or choose --policy truncate/warn", flush=True)
            sys.exit(2)
        out_name = f"{new_id}.html" if use_namespace else comp_file
        (comp_out / out_name).write_text(filled_html, encoding="utf-8")
        all_filled += filled
        all_missing += [{"comp": comp_file, "key": k} for k in missing]
        all_over += over
        used_keys |= used

    # Measured autofit: compositions whose copy column follows the fixed-box
    # contract get a Chromium-measured uniform font scale baked in. Text that
    # stays over capacity at the floor scale is rejected with exact geometry.
    autofit_report = {}
    try:
        sys.path.insert(0, str(ROOT / "scripts" / "video"))
        import text_autofit
        autofit_files = []
        for comp in sorted(comp_out.glob("*.html")):
            raw = comp.read_text(encoding="utf-8")
            if is_autofit_composition(raw):
                autofit_files.append(comp)
        if autofit_files:
            worst = None
            rejects = []
            per_comp = {}
            for comp in autofit_files:
                raw_check = comp.read_text(encoding="utf-8")
                if "data-wrap-autofit" in raw_check:
                    r = text_autofit.measure_wrap_file(comp, outdir)
                else:
                    r = text_autofit.measure_file(comp, outdir)
                per_comp[comp.name] = r
                if r["scale"] is None:
                    rejects.extend(r["rejects"])
                elif r["slots"]:
                    worst = r["scale"] if worst is None else min(worst, r["scale"])
            if rejects:
                for rj in rejects:
                    print(f"AUTOFIT-REJECT {rj['slot']}: {rj['reason']}", flush=True)
                print("fit aborted: text exceeds the fixed box even at minimum readable size", flush=True)
                sys.exit(2)
            if worst is not None and worst != 1.0:
                for comp in autofit_files:
                    if per_comp[comp.name]["slots"]:
                        bake_autofit_scale(comp, worst)
            # Owner reversal 2026-12-10: vertical centering of sparse copy was
            # rejected outright - text keeps the natural top-left flow. The
            # measure-then-rewrite balance machinery is deleted, not disabled:
            # layout may not be derived from rendered geometry at all.
            autofit_report = {"scale": worst, "measured": sorted(per_comp), "baked": worst is not None and worst != 1.0}
    except SystemExit:
        raise
    except Exception as exc:
        print(f"WARN autofit measurement skipped: {exc}", flush=True)

    if report.get("headline_rejects"):
        for hr in report["headline_rejects"]:
            print(f"HEADLINE-REJECT {hr['text'][:30]}...: needs {hr['need_at_min']}px at 36px floor, budget {hr['budget']}px - split the headline, never ellipsize", flush=True)
        sys.exit(2)

    all_unknown = [{"key": k} for k in spec_slots if k not in template_keys]
    summary = {
        "template": args.template,
        "id_prefix": prefix,
        "filled": len(all_filled),
        "unfilled_slots": all_missing,
        "unknown_keys": all_unknown,
        "capacity_warnings": all_over,
        "anim_seconds": catalog["anim_seconds"],
        "tail_behaviour": catalog["tail_behaviour"],
        "fit_window": catalog["fit_window"],
        "autofit": autofit_report,
    }
    if args.project:
        # copy every root-level support file (css, hyperframes.json, motion assets manifests)
        for f in tdir.iterdir():
            if f.is_file() and f.suffix in (".html", ".css", ".js", ".json") and f.name != "TEMPLATE.md":
                shutil.copy2(f, outdir / f.name)
        # patch the runtime variable schema on index.html: data-var-text elements are
        # filled at runtime from data-composition-variables defaults, so the index copy
        # must carry the episode content, not the sample text.
        index_copy = outdir / "index.html"
        if index_copy.exists():
            idx_src = index_copy.read_text(encoding="utf-8")
            idx_src = patch_variables_schema(idx_src, spec_slots)
            index_copy.write_text(idx_src, encoding="utf-8")
        # project mode keeps ids and filenames unchanged: index.html works as-is,
        # but asset refs inside compositions were prefixed to assets/<template>/,
        # so undo that prefixing and use the plain copied assets tree instead.
        proj_assets = outdir / "assets" / args.template
        if proj_assets.exists():
            # move copied assets up to plain assets/
            for item in proj_assets.iterdir():
                dest = outdir / "assets" / item.name
                if dest.exists():
                    if dest.is_dir():
                        shutil.copytree(item, dest, dirs_exist_ok=True)
                    else:
                        shutil.copy2(item, dest)
                else:
                    shutil.move(str(item), str(dest))
            shutil.rmtree(proj_assets)
            # rewrite comp html asset refs back to plain assets/
            for comp_html in comp_out.glob("*.html"):
                txt = comp_html.read_text(encoding="utf-8")
                txt = txt.replace(f"assets/{args.template}/", "assets/")
                comp_html.write_text(txt, encoding="utf-8")

    # --- camera move validation (declarative, per image-slot brief 2026-12-06) ---
    moves = content.get("moves", [])
    move_errors, validated_moves = [], []
    if moves:
        try:
            from PIL import Image as _Img
        except ImportError:
            _Img = None
        PRIMS = {"zoom-in", "zoom-out", "pan", "focus"}
        if len(moves) > 2:
            move_errors.append(f"too many moves: {len(moves)} > 2 per shot (visual density discipline)")
        anim_end = catalog["anim_seconds"]
        occupancy = []
        media_dims = {}
        def dims_for(key):
            if key in media_dims:
                return media_dims[key]
            path = media_map.get(key)
            if not path:
                return None
            cand = outdir / path
            if not cand.exists():
                cand = Path(path)
            if _Img and cand.exists():
                try:
                    with _Img.open(cand) as im:
                        media_dims[key] = im.size
                        return im.size
                except Exception:
                    return None
            return None
        def resolve_time(at, timing_map):
            if isinstance(at, (int, float)):
                return float(at), None
            if isinstance(at, str) and at.startswith("sent:"):
                if timing_map and at[5:] in timing_map:
                    return float(timing_map[at[5:]]), None
                return None, f"sentence ref {at!r} cannot resolve without a timing map"
            return None, f"bad 'at': {at!r} (use seconds or 'sent:<id>')"
        timing_map = content.get("timing_map")
        for i, mv in enumerate(moves):
            prim = mv.get("type")
            tag = f"move[{i}]({prim})"
            if prim not in PRIMS:
                move_errors.append(f"{tag}: unknown primitive (expected one of {sorted(PRIMS)})")
                continue
            at, err = resolve_time(mv.get("at"), timing_map)
            if err:
                move_errors.append(f"{tag}: {err}")
                continue
            hold = float(mv.get("hold", mv.get("duration", 1.5)))
            if at is not None and (at < 0 or at + hold > anim_end + 0.5):
                move_errors.append(f"{tag}: at {at}+{hold}s exceeds animation window {anim_end}s")
            if prim in ("zoom-in", "pan", "focus"):
                region = mv.get("region") or mv.get("to")
                if not region or len(region) != 4:
                    move_errors.append(f"{tag}: region must be [x,y,w,h] normalized")
                    continue
                x, y, w, h = region
                if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > 1.0001 or y + h > 1.0001:
                    move_errors.append(f"{tag}: region {[x,y,w,h]} out of bounds or empty")
            if prim == "pan" and (not mv.get("from") or len(mv["from"]) != 4):
                move_errors.append(f"{tag}: pan requires both 'from' and 'to' regions")
            if prim == "zoom-in":
                scale = float(mv.get("scale", 0))
                if not (1.5 <= scale <= 3.0):
                    move_errors.append(f"{tag}: scale {scale} outside 1.5-3.0")
                media_key = mv.get("media")
                if media_key:
                    dims = dims_for(media_key)
                    if dims:
                        rx, ry, rw, rh = mv["region"]
                        eff = rw * dims[0] * scale
                        if eff < 960:
                            move_errors.append(f"{tag}: zoomed region yields only {eff:.0f}px effective width (<960 for 1920 canvas); enlarge region or lower scale")
            occupancy.append((at, at + hold, tag))
            validated_moves.append(mv)
        occupancy.sort()
        for (s1, e1, t1), (s2, e2, t2) in zip(occupancy, occupancy[1:]):
            if s2 < e1 + 0.3:
                move_errors.append(f"moves overlap or gap<0.3s: {t1} [{s1:.1f}-{e1:.1f}] vs {t2} [{s2:.1f}-{e2:.1f}]")
    summary["moves"] = validated_moves
    summary["move_errors"] = move_errors
    if move_errors:
        (outdir / "fit-report.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
        for e in move_errors:
            print("MOVE-ERROR", e, flush=True)
        print("fit aborted: fix camera moves", flush=True)
        sys.exit(2)

    # bake validated zoom-in moves into the zoom-layer (owner ruling 2026-12-09:
    # dense information images must stay large and legible; the camera zooms
    # instead of shrinking the evidence). Input-side deterministic baking:
    # the runtime script only reads dimensions, never invents geometry.
    zoom_moves = [mv for mv in validated_moves if mv.get("type") == "zoom-in"]
    if zoom_moves:
        payload = json.dumps(zoom_moves, ensure_ascii=False).replace("'", "&#39;")
        baked_any = False
        for comp_html in comp_out.glob("*.html"):
            txt = comp_html.read_text(encoding="utf-8")
            if 'class="zoom-layer"' not in txt:
                continue
            txt = txt.replace('class="zoom-layer"', f'class="zoom-layer" data-zoom-moves=\'{payload}\'', 1)
            comp_html.write_text(txt, encoding="utf-8")
            baked_any = True
        summary["zoom_moves_baked"] = baked_any

    (outdir / "fit-report.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: (v if not isinstance(v, list) else len(v)) for k, v in summary.items()}, ensure_ascii=False), flush=True)
    if all_unknown:
        print("UNKNOWN keys in content json (not in template):", [u["key"] for u in all_unknown], flush=True)
    if all_missing:
        print("NOTE unfilled template slots keep sample text:", [m["key"] for m in all_missing], flush=True)


if __name__ == "__main__":
    main()
