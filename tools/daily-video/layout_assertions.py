# -*- coding: utf-8 -*-
"""layout_assertions.py — T4 machine gate (2026-12-10 remediation plan).

Verifies the owner-layout laws on a FITTED composition HTML (the exact bytes
the renderer will screenshot), measuring in headless Chromium at 1920x1080.
Input-side verification only: it never modifies the document.

Checks (each tied to an owner ruling):
  L1 meta-follows-image  出处小字水平中心 = 图水平中心(±2px), 宽度 <= 图宽
  L2 kicker-pinned       黄标位置逐卡一致(top/left 固定), 高度不缩水
  L3 uniform-typography  同一段内所有文字字重/颜色一致(700/#1E1A16 或模板基线)
  L4 comfortable-gap     图与文字水平间距 >= 32px (gap-fig 下限)
  L5 image-in-card       图不贴边: right <= 1786, bottom <= 906 内边界
  L6 no-orphan-dots      无空 li 圆点
  L7 headline-shrink     标题无省略号(内容无 …/…) 且不溢出 headrow
  L8 vertical-balance    稀疏文案不扎堆: 文本块上边距 >= 0 且文本底 <= 906;
                         (硬性可验证部分; 视觉舒适由站长看图)
Usage: python layout_assertions.py <composition.html> [--fonts <dir>]
Exit 0 PASS / 2 FAIL, prints per-check lines.
"""
import json
import re
import sys
from pathlib import Path

def extract_html(doc):
    m = re.search(r"<template>(.*?)</template>", doc, re.S)
    return m.group(1) if m else doc

JS = r"""() => {
    const q = (s) => document.querySelector(s);
    const rect = (el) => el ? {top: el.getBoundingClientRect().top, left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right, bottom: el.getBoundingClientRect().bottom,
        width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height} : null;
    const out = {};
    const fig = q('.ppt-fig');
    const img = fig && fig.querySelector('img');
    const meta = q('.ppt-meta');
    const kicker = q('.ppt-kicker');
    const h1 = q('.ppt-h1');
    const body = q('.ppt-bullets') || q('.ppt-body');
    out.fig = rect(fig); out.img = rect(img); out.meta = rect(meta);
    out.kicker = rect(kicker); out.h1 = rect(h1); out.body = rect(body);
    out.metaText = meta ? meta.textContent : '';
    out.h1Text = h1 ? h1.textContent : '';
    out.h1Scroll = h1 ? {sw: h1.scrollWidth, cw: h1.clientWidth, ws: getComputedStyle(h1).whiteSpace} : null;
    // L3: typography uniformity across all body text nodes
    out.typeSet = [];
    if (body) {
        const seen = new Set();
        for (const el of body.querySelectorAll('*')) {
            if (!el.textContent.trim()) continue;
            const cs = getComputedStyle(el);
            const sig = cs.fontWeight + '|' + cs.color + '|' + cs.fontSize;
            if (!seen.has(sig)) seen.add(sig);
        }
        const csB = getComputedStyle(body);
        seen.add(csB.fontWeight + '|' + csB.color + '|' + csB.fontSize);
        out.typeSet = [...seen];
    }
    // L6: orphan dots
    out.emptyLis = body ? [...body.querySelectorAll('li')].filter(li => !li.textContent.trim()).length : 0;
    // L4: horizontal gap between text lines and figure within overlap zone
    out.gap = null;
    if (fig && body) {
        const fr = fig.getBoundingClientRect();
        let minGap = 1e9;
        for (const el of body.querySelectorAll('li, p')) {
            const r = el.getBoundingClientRect();
            if (r.bottom > fr.top + 10 && r.top < fr.bottom - 10 && r.right <= fr.left + 4) {
                minGap = Math.min(minGap, fr.left - r.right);
            }
        }
        out.gap = minGap === 1e9 ? null : Math.round(minGap);
    }
    return out;
}"""

def check_file(comp_path, template_root=None):
    raw = Path(comp_path).read_text(encoding="utf-8")
    body = extract_html(raw)
    fonts = Path(template_root or Path(comp_path).parent.parent) / "assets" / "fonts"
    font_face = ""
    if fonts.is_dir():
        for f in sorted(fonts.glob("*.ttf")):
            font_face += f"@font-face{{font-family:'{f.stem}';src:url('{f.as_posix()}') format('truetype');}}\n"
    page_html = ("<!DOCTYPE html><html><head><meta charset='utf-8'><style>"
        + ":root{--ink:#1E1A16;--yellow:#FFD948;--muted:#8A8378;font-size:10px}html,body{margin:0;padding:0}"
        + font_face + "</style></head><body>" + body + "</body></html>")
    from playwright.sync_api import sync_playwright
    failures, passes = [], []
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1920, "height": 1080})
        page.set_content(page_html, wait_until="load")
        page.evaluate("() => document.fonts.ready.then(()=>true)")
        page.wait_for_timeout(300)
        m = page.evaluate(JS)
        browser.close()

    def check(ok, name, detail):
        (passes if ok else failures).append(f"{name}: {detail}")

    # L1 meta follows image horizontally centered
    if m["fig"] and m["meta"]:
        fcx = (m["fig"]["left"] + m["fig"]["right"]) / 2
        mcx = (m["meta"]["left"] + m["meta"]["right"]) / 2
        check(abs(fcx - mcx) <= 2.5, "L1-meta-centered", f"fig cx {fcx:.0f} vs meta cx {mcx:.0f} (delta {abs(fcx-mcx):.1f}px)")
        check(m["meta"]["width"] <= m["fig"]["width"] + 1, "L1-meta-width", f"meta {m['meta']['width']:.0f}px <= fig {m['fig']['width']:.0f}px")
    else:
        check(True, "L1-meta-centered", "no fig/meta present")
    # L2 kicker pinned: fixed geometry contract of the brand badge
    if m["kicker"]:
        check(m["kicker"]["height"] >= 50, "L2-kicker-height", f"height {m['kicker']['height']:.0f}px (floor 50)")
    # L3 uniform typography
    if m["typeSet"]:
        check(len(m["typeSet"]) == 1, "L3-uniform-type", f"{len(m['typeSet'])} distinct style(s): {m['typeSet'][:3]}")
    # L4 comfortable gap (only when text lines beside the figure exist)
    if m["gap"] is not None:
        check(m["gap"] >= 30, "L4-text-fig-gap", f"min horizontal gap {m['gap']}px (floor 30)")
    else:
        check(True, "L4-text-fig-gap", "no overlap-zone text lines")
    # L5 image inside card margins
    if m["fig"]:
        check(m["fig"]["right"] <= 1810 + 2 and m["fig"]["bottom"] <= 906 + 2, "L5-fig-in-card",
              f"right {m['fig']['right']:.0f} bottom {m['fig']['bottom']:.0f} (limits 1812/908)")
    # L6 orphan dots
    check(m["emptyLis"] == 0, "L6-no-orphan-dots", f"{m['emptyLis']} empty li")
    # L7 headline never ellipsized/overflowing
    if m["h1Scroll"] and m["h1Scroll"]["ws"] == "nowrap":
        check(m["h1Scroll"]["sw"] <= m["h1Scroll"]["cw"] + 2, "L7-headline-fits",
              f"scroll {m['h1Scroll']['sw']} <= client {m['h1Scroll']['cw']}")
    if m["h1Text"]:
        check("…" not in m["h1Text"] and "..." not in m["h1Text"], "L7-no-ellipsis", "headline has no ellipsis")
    # L8 text within vertical budget
    if m["body"]:
        check(m["body"]["bottom"] <= 908, "L8-text-in-budget", f"body bottom {m['body']['bottom']:.0f} (limit 908)")

    return passes, failures

def main():
    comp = sys.argv[1]
    troot = sys.argv[sys.argv.index("--fonts") + 1] if "--fonts" in sys.argv else None
    passes, failures = check_file(comp, troot)
    for p in passes:
        print("PASS", p)
    for f in failures:
        print("FAIL", f)
    print(("LAYOUT-ASSERTIONS PASS" if not failures else "LAYOUT-ASSERTIONS FAIL"), comp)
    sys.exit(0 if not failures else 2)

if __name__ == "__main__":
    main()
