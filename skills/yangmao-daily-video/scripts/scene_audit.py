# -*- coding: utf-8 -*-
"""Engineered animation audit for hand-authored editorial scenes.

Deterministic checks over every shot:
  * motion timeline per 1/15s frame (pixel diff energy)
  * narration beat coverage: every caption beat inside the shot must cause a visible change
  * entrance-only detection (change mass concentrated in the first beat)
  * cut-off detection (still moving on the last frame / gsap duration reaches shot edge)
  * transitional end state (visible element opacity stuck between .05 and .95 at end)
  * blank stage at start/end
  * text geometry: font size floor, clipping/overflow, out-of-stage, text-text overlap, contrast
Writes audit-report.json + audit-report.md.
"""
import io, json, math, re, sys
from pathlib import Path
import numpy as np
from PIL import Image
from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
SCN = None
GSAP_JS = None
BOARD = None
INDEX = None
MIN_ACTIVE = 0.60      # motion-completeness: active time fraction (diff >= 0.12 at 15fps)
MAX_MID_FREEZE = 0.60  # longest static stretch before the last motion
MIN_SETTLE = 0.40      # gsap timeline must end at least this long before the cut

STAGE = {"left": 92, "top": 142, "width": 1736, "height": 784}

def load_data():
    b = json.loads(BOARD.read_text(encoding="utf-8"))
    shots = {x["id"]: x for x in b["shots"] if x.get("id", "").startswith("story-")}
    html = INDEX.read_text(encoding="utf-8")
    caps = [(float(a), float(a) + float(d), t) for a, d, t in re.findall(
        r'class="clip today-caption" data-start="([\d.]+)" data-duration="([\d.]+)"[^>]*><span>([^<]*)</span>', html)]
    return shots, caps

def html_for(sid):
    src = (SCN / f"{sid}.html").read_text(encoding="utf-8")
    src = re.sub(r"</?template>", "", src)
    return ("<!doctype html><html><head><meta charset='utf-8'><style>html,body{margin:0;background:#fff}</style>"
            "<script>" + GSAP_JS.read_text(encoding="utf-8") + "</script><script>window.__timelines={};</script></head><body>"
            + src + "</body></html>")

DOM_PROBE = r"""
() => {
  const stage = document.querySelector('.stg');
  const sr = stage.getBoundingClientRect();
  const out = {texts: [], opacityMid: [], tiny: []};
  const parseRGB = s => { const m = String(s).match(/rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/); return m ? [+m[1],+m[2],+m[3], m[4]===undefined?1:+m[4]] : null; };
  const lum = ([r,g,b]) => { const f=v=>{v/=255;return v<=.03928?v/12.92:Math.pow((v+.055)/1.055,2.4)}; return .2126*f(r)+.7152*f(g)+.0722*f(b); };
  const bgOf = el => { let e=el; while(e && e!==document.documentElement){ const c=parseRGB(getComputedStyle(e).backgroundColor); if(c && c[3]>0.5) return c; e=e.parentElement; } return [255,255,255,1]; };
  const effOp = el => { let op=1,e=el; while(e && e!==document.body){ const cs=getComputedStyle(e); if(cs.display==='none'||cs.visibility==='hidden') return 0; op*=parseFloat(cs.opacity); e=e.parentElement; } return op; };
  const vis = el => effOp(el) >= 0.05;
  const walk = el => {
    for (const c of el.children) { if (c.tagName==='SCRIPT'||c.tagName==='STYLE') continue; walk(c); }
    const own = [...el.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join('').trim();
    const hasTextChild = [...el.children].some(c => c.textContent.trim().length>0);
    const cs = getComputedStyle(el); const op = parseFloat(cs.opacity);
    if (own && vis(el) && !hasTextChild) {
      const r = el.getBoundingClientRect();
      const fs = parseFloat(cs.fontSize);
      const fg = parseRGB(cs.color) || [0,0,0,1]; const bg = bgOf(el);
      const l1=lum(fg), l2=lum(bg); const contrast = (Math.max(l1,l2)+.05)/(Math.min(l1,l2)+.05);
      const clipped = el.scrollWidth > el.clientWidth+1 || el.scrollHeight > el.clientHeight+1;
      out.texts.push({text: own.slice(0,26), x: Math.round(r.left - sr.left), y: Math.round(r.top - sr.top), w: Math.round(r.width), h: Math.round(r.height), fs: Math.round(fs), contrast: Math.round(contrast*10)/10, clipped});
    }
    if (el !== stage && (op > 0.05 && op < 0.95)) {
      const r = el.getBoundingClientRect();
      if (r.width>2 && r.height>2) out.opacityMid.push({tag: el.id || el.className.toString().slice(0,24), op: Math.round(op*100)/100});
    }
    if (vis(el)) {
      const r = el.getBoundingClientRect();
      const fs = parseFloat(cs.fontSize);
      if (cs.fontSize && r.width>0 && r.height>0 && fs < 22 && el.children.length===0 && own) out.tiny.push({text: own.slice(0,16), fs});
    }
  };
  walk(stage);
  const states = [];
  let ki = 0;
  for (const el of stage.querySelectorAll('*')) { ki++;
    const own = [...el.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent.trim()).join('').trim();
    if (el.tagName==='SCRIPT'||el.tagName==='STYLE') continue;
    const r = el.getBoundingClientRect();
    if (r.width>=60 && r.height>=30 || own) states.push({k: ki, tag: (el.id||el.className.toString()||el.tagName).slice(0,24), op: Math.round(effOp(el)*100)/100, x: Math.round(r.left-sr.left), y: Math.round(r.top-sr.top), w: Math.round(r.width), h: Math.round(r.height), txt: own.slice(0,12)});
  }
  out.states = states;
  return out;
}
"""

def overlap(a, b):
    return not (a["x"]+a["w"] <= b["x"] or b["x"]+b["w"] <= a["x"] or a["y"]+a["h"] <= b["y"] or b["y"]+b["h"] <= a["y"])

def audit_shot(pg, sid, shot, caps, tmpdir):
    dur = float(shot["end"]) - float(shot["start"])
    a, z = float(shot["start"]), float(shot["end"])
    pg.set_content(html_for(sid), wait_until="load")
    pg.evaluate("async()=>{await document.fonts.ready}")
    gdur = pg.evaluate("(sid)=>{const t=window.__timelines[sid]; return t?t.duration():null}", sid)
    issues = []
    if gdur is None:
        return {"id": sid, "issues": [{"code": "NO_TIMELINE", "detail": "timeline missing"}]}
    if gdur > dur - 0.04:
        issues.append({"code": "CUT_OFF_TIMELINE", "detail": f"gsap timeline duration {gdur:.2f}s >= shot {dur:.2f}s (action reaches the cut)"})
    # sample at 15 fps
    fps = 15
    n = int(round(dur * fps))
    times = [min(dur - 0.02, i / fps) for i in range(n + 1)]
    frames = []
    dom_last = None; dom_first = None
    text_issues = {}
    for t in times:
        pg.evaluate("(a)=>{window.__timelines[a.sid].seek(a.t,false);}", {"sid": sid, "t": t})
        png = pg.screenshot(clip={"x": STAGE["left"], "y": STAGE["top"], "width": STAGE["width"], "height": STAGE["height"]})
        im = Image.open(io.BytesIO(png)).convert("L").resize((434, 196))
        frames.append(np.asarray(im, dtype=np.float32))
    # diffs
    diffs = [float(np.mean(np.abs(frames[i+1] - frames[i]))) for i in range(len(frames)-1)]
    total = sum(diffs)
    # per-caption-beat coverage
    beats = [(max(c[0], a) - a, min(c[1], z) - a, c[2]) for c in caps if c[0] < z - 1e-6 and c[1] > a + 1e-6]
    for b0, b1, txt in beats:
        idx = [i for i, t in enumerate(times[:-1]) if b0 <= t < b1]
        energy = sum(diffs[i] for i in idx if i < len(diffs))
        if energy < 0.08 and b1 - b0 >= 0.55:
            issues.append({"code": "DEAD_BEAT", "detail": f"口播 {b0:.2f}-{b1:.2f}s「{txt}」区间画面无可见变化 (energy {energy:.3f})"})
    # entrance-only: motion mass after first beat
    if len(beats) >= 2:
        first_end = beats[0][1]
        idx_rest = [i for i, t in enumerate(times[:-1]) if t >= first_end]
        rest = sum(diffs[i] for i in idx_rest if i < len(diffs))
        if total > 0.15 and rest / max(total, 1e-6) < 0.12:
            issues.append({"code": "ENTRANCE_ONLY", "detail": f"动作只在前段，之后几乎不再变 ({rest:.2f}/{total:.2f})"})
    # cut-off at end
    tail_energy = sum(diffs[-4:]) if len(diffs) >= 4 else sum(diffs)
    if tail_energy > max(0.6, total * 0.10):
        issues.append({"code": "MOVING_AT_CUT", "detail": f"镜头最后一帧仍在明显运动 (tail energy {tail_energy:.2f} / total {total:.2f})"})
    # settle hold: last visible motion must land >= 0.30s before the cut
    motion_idx = [i for i, d in enumerate(diffs) if d >= 0.12]
    if motion_idx:
        last_t = times[motion_idx[-1] + 1]
        hold = (dur - 0.03) - last_t
        if hold < 0.30:
            issues.append({"code": "LATE_SETTLE", "detail": f"最后动作 {last_t:.2f}s 才落定，距切镜仅 {hold:.2f}s（结果停留不足 0.3s）"})
    # cue latency inside each beat
    for b0, b1, txt in beats:
        if b1 - b0 < 0.45: continue
        onset = None
        for i, d in enumerate(diffs):
            if d >= 0.12 and b0 - 0.05 <= times[i] <= b1:
                onset = times[i]; break
        if onset is not None and onset - b0 > 0.6:
            issues.append({"code": "CUE_LATE", "detail": f"口播 {b0:.2f}s「{txt}」后 {onset-b0:.2f}s 画面才动"})
    # blank stage first / last frame
    for label, fr in (("start", frames[0]), ("end", frames[-1])):
        nonwhite = float(np.mean(fr < 245))
        if nonwhite < 0.004:
            issues.append({"code": "BLANK_STAGE", "detail": f"{label} frame stage is blank (non-white {nonwhite:.4f})"})
    if total < 0.12:
        issues.append({"code": "STATIC_SHOT", "detail": f"整镜几乎无变化 (energy {total:.3f})"})
    # ---- motion-completeness checks (2026-12-21 站长定案, references/motion-completeness.md) ----
    _active = [d >= 0.12 for d in diffs]
    _dts = [times[i+1] - times[i] for i in range(len(diffs))]
    _act_t = sum(dt for dt, a in zip(_dts, _active) if a)
    active_frac = _act_t / dur
    _last = max((i for i, a in enumerate(_active) if a), default=-1)
    longest_mid = cur = 0.0
    for i in range(0, max(_last, 0)):
        if not _active[i]:
            cur += _dts[i]; longest_mid = max(longest_mid, cur)
        else:
            cur = 0.0
    if active_frac < MIN_ACTIVE:
        issues.append({"code": "RHYTHM_THIN", "detail": f"有运动的时间只占 {active_frac:.0%}（硬线 ≥{MIN_ACTIVE:.0%}）"})
    if longest_mid > MAX_MID_FREEZE:
        issues.append({"code": "MID_FREEZE", "detail": f"镜中静止 {longest_mid:.2f}s（硬线 ≤{MAX_MID_FREEZE:.2f}s）"})
    if gdur > dur - MIN_SETTLE:
        issues.append({"code": "LATE_FINISH", "detail": f"时间轴 {gdur:.2f}s 收尾，距切镜仅 {dur - gdur:.2f}s（硬线留 ≥{MIN_SETTLE:.2f}s）"})
    _src = (SCN / f"{sid}.html").read_text(encoding="utf-8")
    _js = _src[_src.find("__timelines"):] if "__timelines" in _src else ""
    _STATE = ("width", "height", "rotation", "scaleX", "scaleY", "strokeDashoffset", "backgroundColor", "borderColor")
    _has_state = any(k in _js for k in _STATE)
    _long_tween = any(float(x) >= 0.8 for x in re.findall(r"duration:\s*([\d.]+)", _js))
    if not _has_state and not _long_tween:
        issues.append({"code": "ENTRANCE_STYLE", "detail": "整镜补间只有 opacity/scale/x/y 入场，没有连续状态量"})
    # DOM probes at start, middle, end
    probes = {}
    for label, t in (("before_end", max(0.0, dur - 0.40)), ("start", 0.05), ("mid", dur/2), ("end", dur - 0.05)):
        pg.evaluate("(a)=>{window.__timelines[a.sid].seek(a.t,false);}", {"sid": sid, "t": t})
        probes[label] = pg.evaluate(DOM_PROBE)
    # in-flight detection: opacity or geometry still changing in the last 0.5s before the cut
    prev = {s["k"]: s for s in probes["before_end"]["states"]}
    for st in probes["end"]["states"]:
        p0 = prev.get(st["k"])
        if not p0: continue
        if abs(st["op"] - p0["op"]) > 0.04 and 0.03 < st["op"] < 0.97:
            issues.append({"code": "END_IN_FLIGHT", "detail": f"切镜前 0.5s 内仍在做透明度过渡: {st['tag']} {p0['op']}→{st['op']} {st['txt']!r}"})
        elif max(abs(st["x"]-p0["x"]), abs(st["y"]-p0["y"]), abs(st["w"]-p0["w"]), abs(st["h"]-p0["h"])) > 4 and (st["txt"] or (st["w"]>=120 and st["h"]>=60)):
            issues.append({"code": "END_MOVING", "detail": f"切镜前 0.5s 内位置/尺寸仍在变: {st['tag']} → 停在 ({st['x']},{st['y']},{st['w']}x{st['h']}) {st['txt']!r}"})
    # ghost placeholders left at the end (0.05 < opacity < 0.95)
    _ghosts = [x for x in probes["end"]["states"] if 0.05 < x["op"] < 0.95 and ((x.get("w", 0) >= 60 and x.get("h", 0) >= 30) or x.get("txt"))]
    if len(_ghosts) > 6:
        issues.append({"code": "GHOST_END", "detail": f"终帧残留 {len(_ghosts)} 个半透明块（硬线 ≤6）"})
    # text checks across probes (dedupe)
    for label in ("start", "mid", "end"):
        texts = probes[label]["texts"]
        for tx in texts:
            if tx["fs"] < 22:
                issues.append({"code": "SMALL_TEXT", "detail": f"[{label}] 字号 {tx['fs']}px < 22px: {tx['text']!r}"})
            if tx["x"] < -2 or tx["y"] < -2 or tx["x"] + tx["w"] > STAGE["width"] + 2 or tx["y"] + tx["h"] > STAGE["height"] + 2:
                issues.append({"code": "TEXT_OUT_OF_STAGE", "detail": f"[{label}] {tx['text']!r} box {tx['x']},{tx['y']},{tx['w']},{tx['h']}"})
            if tx["clipped"]:
                issues.append({"code": "TEXT_CLIPPED", "detail": f"[{label}] 溢出裁切: {tx['text']!r}"})
            if tx["contrast"] < 3.0:
                issues.append({"code": "LOW_CONTRAST", "detail": f"[{label}] 对比度 {tx['contrast']} < 3.0: {tx['text']!r}"})
        for i in range(len(texts)):
            for j in range(i + 1, len(texts)):
                a_, b_ = texts[i], texts[j]
                ix = max(0, min(a_["x"]+a_["w"], b_["x"]+b_["w"]) - max(a_["x"], b_["x"]))
                iy = max(0, min(a_["y"]+a_["h"], b_["y"]+b_["h"]) - max(a_["y"], b_["y"]))
                if ix > 2 and iy > 2:
                    issues.append({"code": "TEXT_OVERLAP", "detail": f"[{label}] {a_['text']!r} <> {b_['text']!r} ({ix}x{iy}px)"})
    # dedupe issues
    seen = set(); uniq = []
    for it in issues:
        k = (it["code"], it["detail"])
        if k not in seen:
            seen.add(k); uniq.append(it)
    return {"id": sid, "dur": round(dur, 2), "beats": [(round(b0, 2), round(b1, 2), txt) for b0, b1, txt in beats],
            "motion": {"total": round(total, 2), "tail": round(tail_energy, 2), "gdur": round(gdur, 2)}, "issues": uniq}

def main():
    global SCN, GSAP_JS, BOARD, INDEX
    import argparse
    ap = argparse.ArgumentParser(description="Daily editorial scene audit: mechanical checks + motion-completeness rhythm lines")
    ap.add_argument("--scenes", required=True, help="folder with story-XXX.html scene files")
    ap.add_argument("--board", required=True, help="board.json of the cut")
    ap.add_argument("--index", required=True, help="review project index.html (caption timings)")
    ap.add_argument("--gsap", required=True, help="gsap.min.js path")
    ap.add_argument("--ids", default="", help="comma list, e.g. story-012,story-028 (default: all story scenes present)")
    ap.add_argument("--out", default="", help="report json path (default: <scenes>/../scene-audit-report.json)")
    a = ap.parse_args()
    SCN, GSAP_JS, BOARD, INDEX = Path(a.scenes), Path(a.gsap), Path(a.board), Path(a.index)
    shots, caps = load_data()
    if a.ids:
        ids = [x.strip() for x in a.ids.split(",") if x.strip()]
    else:
        ids = [sid for sid in sorted(shots) if (SCN / f"{sid}.html").is_file()]
    report = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()
        pg = br.new_page(viewport={"width": 1920, "height": 1080})
        for sid in ids:
            r = audit_shot(pg, sid, shots[sid], caps, None)
            report.append(r)
            print(sid, len(r["issues"]), "|", "; ".join(f"{i['code']}" for i in r["issues"])[:170], flush=True)
        br.close()
    out = Path(a.out) if a.out else SCN.parent / "scene-audit-report.json"
    out.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    code_count = {}
    for r in report:
        for i in r["issues"]:
            code_count[i["code"]] = code_count.get(i["code"], 0) + 1
    print("SUMMARY", json.dumps(code_count, ensure_ascii=False), "shots_with_issues", sum(1 for r in report if r["issues"]))

if __name__ == "__main__":
    main()
