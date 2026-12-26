"""Deterministic text autofit for slot templates.

Measures template compositions in headless Chromium with the real brand
fonts at 1920x1080, finds the largest uniform font scale at which every text
slot fits its fixed box, and reports per-slot geometry truth. The fitter
bakes the resulting scale into the copy column, so rendered output is byte
deterministic: no runtime layout guesswork, no truncation surprises.

Usage:
    python tools/daily-video/text_autofit.py <project_or_template_dir> [--scale-out fit-scale.json]

Input is a fitted project directory (compositions/*.html already filled) or
a raw template directory. Output JSON: {"scale": 0.84, "slots": {...},
"rejects": [...]} per composition file.
"""
import json
import re
import sys
from pathlib import Path

STEPS = [round(1.0 - i * 0.02, 2) for i in range(0, 16)]  # 1.00 .. 0.70
FLOOR = 0.7  # editorial floor: below this the headline look is broken, reject the input
FONT_TIERS = [38, 32, 26]  # shrink-only ladder, floor 26px per owner ruling 2026-12-09 (26px is the bottom line; denser copy must split into more beats, not shrink further)
BASE_BODY_PX = 38  # template base body font-size (bake target unit)


def has_wrap_autofit(html_src):
    return "data-wrap-autofit" in html_src


def extract_html(doc):
    m = re.search(r"<template>(.*?)</template>", doc, re.S)
    return m.group(1) if m else doc


def measure_wrap_file(comp_path, template_root):
    """Tier-based vertical-fill autofit for wrap layouts (2026-12-09 站长版式裁决).

    The image keeps its px size baked by the fitter (image-first priority).
    Body typography (.ppt-bullets / .ppt-body) scales through discrete px
    tiers, choosing the LARGEST size at which the deepest text/image bottom
    stays above data-text-limit and image bottom stays above the meta-drop
    line (886px). Headline/kicker sizes never scale: the whole video keeps
    one constant headline rhythm. Below the floor tier the input is rejected.
    """
    raw = comp_path.read_text(encoding="utf-8")
    body = extract_html(raw)
    fonts = template_root / "assets" / "fonts"
    font_face = ""
    for f in sorted(fonts.glob("*.ttf")):
        family = f.stem
        font_face += (
            f"@font-face{{font-family:'{family}';src:url('{f.as_posix()}') format('truetype');}}\n"
        )
    vars_css = ":root{--ink:#1E1A16;--yellow:#FFD948;--red:#E0452C;--muted:#8A8378;font-size:10px}\n"
    page_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'><style>"
        + vars_css + font_face
        + "html,body{margin:0;padding:0}</style></head><body>"
        + body + "</body></html>"
    )
    from playwright.sync_api import sync_playwright

    result = {"composition": comp_path.name, "scale": None, "slots": {}, "rejects": [], "mode": "wrap-tiers"}
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1920, "height": 1080})
        page.set_content(page_html, wait_until="load")
        page.evaluate("() => document.fonts.ready.then(()=>true)")
        page.wait_for_timeout(300)

        def fits(px):
            return page.evaluate(
                """(px) => {
                    const root = document.querySelector('[data-wrap-autofit]');
                    if (!root) return {ok: false, detail: {error: 'wrap root not found'}};
                    const bodyEl = root.querySelector('.ppt-bullets') || root.querySelector('.ppt-body');
                    if (bodyEl) bodyEl.style.fontSize = px + 'px';
                    const limit = parseFloat(root.getAttribute('data-text-limit') || '906');
                    const detail = {};
                    let ok = true;
                    let deepest = 0;
                    for (const el of root.querySelectorAll('[data-var-text], .ppt-fig')) {
                        const r = el.getBoundingClientRect();
                        if (!r.width && !r.height) continue;
                        deepest = Math.max(deepest, r.bottom);
                        detail[el.getAttribute('data-var-text') || el.className] = {
                            bottom: Math.round(r.bottom), right: Math.round(r.right),
                        };
                    }
                    const figEl = root.querySelector('.ppt-fig');
                    if (figEl) {
                        const fr = figEl.getBoundingClientRect();
                        if (fr.bottom > """ + str(886) + """) { ok = false; detail.__fig__ = {bottom: Math.round(fr.bottom), limit: 886}; }
                    }
                    const wide = [];
                    for (const el of root.querySelectorAll('[data-var-text]')) {
                        const cs = getComputedStyle(el);
                        // meta (source line) truncates by owner ruling; every other
                        // nowrap element must SHRINK, never ellipsize (owner ruling
                        // 2026-12-09: a title has no ellipsis). The fitter shrinks
                        // headlines/kickers input-side, so any remaining overflow
                        // here means the input must be rejected.
                        const isMeta = el.classList.contains('ppt-meta');
                        if (cs.whiteSpace === 'nowrap' && !isMeta
                            && el.scrollWidth > el.clientWidth + 2) {
                            wide.push(el.getAttribute('data-var-text'));
                            ok = false;
                        }
                    }
                    if (deepest > limit + 2) ok = false;
                    detail.__wrap__ = {fits: deepest <= limit + 2, deepest: Math.round(deepest), limit, wide, px};
                    return {ok, detail};
                }""",
                px,
            )

        best = None
        best_detail = None
        for px in FONT_TIERS:
            r = fits(px)
            if r["ok"]:
                best = px
                best_detail = r["detail"]
                break
            best_detail = r["detail"]

        browser.close()

    if best is None:
        result["scale"] = None
        w = (best_detail or {}).get("__wrap__", {})
        result["rejects"].append({
            "slot": "__wrap__",
            "reason": (
                f"content bottom {w.get('deepest')}px exceeds limit {w.get('limit')}px even at floor tier {FONT_TIERS[-1]}px"
                + (f"; nowrap overflow in {w.get('wide')}" if w.get("wide") else "")
            ),
        })
    else:
        result["scale"] = best / BASE_BODY_PX
        w = (best_detail or {}).get("__wrap__", {})
        result["slots"]["__wrap__"] = {
            "fits_at_px": best,
            "deepest_bottom": w.get("deepest"),
            "limit": w.get("limit"),
        }
    return result


def measure_file(comp_path, template_root):
    """Returns dict with scale, per-slot fit table, and rejection details."""
    raw = comp_path.read_text(encoding="utf-8")
    body = extract_html(raw)
    fonts = template_root / "assets" / "fonts"
    font_face = ""
    for f in sorted(fonts.glob("*.ttf")):
        family = f.stem
        font_face += (
            f"@font-face{{font-family:'{family}';src:url('{f.as_posix()}') format('truetype');}}\n"
        )
    # brand variables normally come from the chassis css; supply the palette
    vars_css = ":root{--ink:#1E1A16;--yellow:#FFD948;--red:#E0452C;--muted:#8A8378;font-size:10px}\n"
    page_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'><style>"
        + vars_css + font_face
        + "html,body{margin:0;padding:0}</style></head><body>"
        + body + "</body></html>"
    )
    from playwright.sync_api import sync_playwright

    result = {"composition": comp_path.name, "scale": None, "slots": {}, "rejects": []}
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1920, "height": 1080})
        page.set_content(page_html, wait_until="load")
        page.evaluate("document.fonts.ready.then(()=>true)")
        page.wait_for_timeout(300)
        cols = page.evaluate(
            """() => {
                const out = [];
                for (const el of document.querySelectorAll('[data-var-text]')) {
                    let col = el.parentElement;
                    while (col && getComputedStyle(col).fontSize !== '10px') col = col.parentElement;
                    out.push({key: el.getAttribute('data-var-text'), colClass: col ? col.className : null});
                }
                return out;
            }"""
        )
        if not cols:
            browser.close()
            result["scale"] = 1.0
            return result
        col_class = cols[0]["colClass"]
        slot_keys = sorted({c["key"] for c in cols})

        def fits(scale):
            return page.evaluate(
                """([colClass, scale]) => {
                    const col = document.querySelector('.' + colClass.split(' ')[0]);
                    if (!col) return {ok: false, detail: {error: 'column not found'}};
                    col.style.fontSize = (10 * scale) + 'px';
                    const detail = {};
                    let ok = true;
                    const TOL = 2; // px of line-box rounding slack
                    const els = [...col.querySelectorAll('[data-var-text]')];
                    // width capture must happen at fixed layout, before unclamping
                    const widths = els.map(el => el.clientWidth);
                    // unclamp everything: slots lose max-height, column loses fixed height,
                    // flex shrink is neutralised so we measure natural typography
                    const caps = els.map(el => {
                        const cap = parseFloat(getComputedStyle(el).maxHeight);
                        el.style.maxHeight = 'none';
                        return cap;
                    });
                    const prevColH = col.style.height;
                    const colCap = col.clientHeight;
                    col.style.height = 'auto';
                    col.style.flexShrink = '0';
                    let colNeed = 0;
                    for (let i = 0; i < els.length; i++) {
                        const el = els[i];
                        const cap = caps[i];
                        const needH = el.scrollHeight;
                        const needW = el.scrollWidth;
                        const boxW = widths[i];
                        const capOk = isNaN(cap) || needH <= cap + TOL;
                        const fitsEl = capOk && needW <= boxW + TOL;
                        detail[el.getAttribute('data-var-text')] = {
                            fits: fitsEl,
                            needH, capH: isNaN(cap) ? null : cap, boxW, needW,
                        };
                        if (!fitsEl) ok = false;
                    }
                    colNeed = col.scrollHeight;
                    col.style.height = prevColH;
                    els.forEach((el) => { el.style.maxHeight = ''; });
                    detail.__column__ = {fits: colNeed <= colCap + TOL, needH: colNeed, capH: colCap};
                    if (colNeed > colCap + TOL) ok = false;
                    return {ok, detail};
                }""",
                [col_class, scale],
            )

        best = None
        best_detail = None
        for s in STEPS:
            r = fits(s)
            if r["ok"]:
                best = s
                best_detail = r["detail"]
                break
            if best_detail is None or s == STEPS[-1]:
                # keep the floor detail for the rejection report
                if s == STEPS[-1]:
                    best_detail = r["detail"]
        browser.close()

    if best is None:
        result["scale"] = None
        for key, d in (best_detail or {}).items():
            if key == "__column__":
                continue
            if not d.get("fits"):
                result["rejects"].append({
                    "slot": key,
                    "reason": f"overflows even at floor scale {FLOOR}: needs {d['needH']}px height, box allows {d['capH']}px",
                })
        if best_detail and not best_detail.get("__column__", {}).get("fits", True):
            result["rejects"].append({
                "slot": "__column__",
                "reason": f"column needs {best_detail['__column__']['needH']}px of its {best_detail['__column__']['capH']}px frame at floor scale {FLOOR}",
            })
    else:
        result["scale"] = best
        for key in slot_keys:
            d = (best_detail or {}).get(key, {})
            result["slots"][key] = {
                "fits_at_scale": best,
                "box": [d.get("boxW"), d.get("capH")],
                "needed_height": d.get("needH"),
            }
    return result


def main():
    args = sys.argv[1:]
    if not args:
        raise SystemExit("usage: text_autofit.py <project_or_template_dir> [--scale-out fit-scale.json]")
    target = Path(args[0])
    scale_out = None
    if "--scale-out" in args:
        scale_out = Path(args[args.index("--scale-out") + 1])
    comp_dir = target / "compositions"
    if not comp_dir.exists():
        raise SystemExit(f"no compositions dir in {target}")
    report = {}
    worst = 1.0
    rejected = False
    for comp in sorted(comp_dir.glob("*.html")):
        r = measure_file(comp, target)
        report[comp.name] = r
        if r["scale"] is None:
            rejected = True
        elif r["slots"]:
            worst = min(worst, r["scale"])
    summary = {"uniform_scale": None if rejected else worst, "rejected": rejected, "compositions": report}
    text = json.dumps(summary, ensure_ascii=False, indent=2)
    if scale_out:
        scale_out.write_text(text, encoding="utf-8")
    print(text, flush=True)
    sys.exit(2 if rejected else 0)


if __name__ == "__main__":
    main()
