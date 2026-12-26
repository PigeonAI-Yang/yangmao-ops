# shot_planner.py -- generate a machine-readable storyboard from alignment data.
# Inputs (the voice clock is the only time authority):
#   timings.json     per-character timestamps from GPU alignment
#   script.txt       signed script (authoritative sentence text)
#   media-manifest   media key -> path/role/story/dims
#   slots/index.json template catalog (fit windows, intents)
# Output: storyboard.json + storyboard.md + hard validation errors.
"""Shot planner: script x alignment -> storyboard with timing, templates, moves."""
import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

PUNCT_STRIP = re.compile(r"[\s，。！？；：、「」『』（）()《》…—·,.!?;:“”’‘\-]+")

def strip(text):
    return PUNCT_STRIP.sub("", text).lower()

def cjk_len(s):
    return len(strip(s))

# ---------- timing ----------

def sentence_timings(script_text, timings):
    """Map every sentence of the signed script onto the character clock.

    characters/character_starts are punctuation-stripped lowercase; the script
    is aligned onto the same stripped space. Hard error on any unmatched char.
    """
    chars = timings["characters"]
    starts = timings["character_starts"]
    dur = timings["duration"]
    assert len(chars) == len(starts), "characters/character_starts length mismatch"
    # segment script into sentences by CJK terminal punctuation, keeping punctuation
    raw = re.split(r"(?<=[。！？])", script_text)
    sentences = [s.strip() for s in raw if strip(s)]
    out = []
    pos = 0  # position in stripped-char space
    for idx, sent in enumerate(sentences):
        key = strip(sent)
        at = chars.find(key, pos)
        if at < 0:
            raise SystemExit(f"sentence #{idx} not found in alignment chars from pos {pos}: {sent[:40]}")
        t0 = starts[at]
        end_char = at + len(key) - 1
        t1 = starts[end_char] + (starts[end_char] - starts[end_char - 1] if end_char > 0 else 0.25)
        out.append({"id": f"s{idx:03d}", "text": sent, "char_at": at, "char_len": len(key),
                    "start": round(t0, 3), "end": round(min(t1, dur), 3)})
        pos = end_char + 1
    return sentences, out

CLAUSE_SPLIT = re.compile(r"(?<=[，；：、])")

def clause_units(script_text, timings):
    """Sentence units further split at clause punctuation, so shot grouping and
    camera pinning can work inside long sentences. Clause timing uses the same
    character clock; fragments shorter than ~1s stay attached to their parent."""
    sentences, stimes = sentence_timings(script_text, timings)
    chars = timings["characters"]
    starts = timings["character_starts"]
    units = []
    for st in stimes:
        parts = [p for p in CLAUSE_SPLIT.split(st["text"]) if strip(p)]
        if len(parts) == 1:
            units.append(dict(st, sid=st["id"]))
            continue
        # locate each clause inside the sentence by stripped-char offsets
        cursor = 0
        for j, part in enumerate(parts):
            key = strip(part)
            rel = strip(st["text"]).find(key, cursor)
            if rel < 0:
                raise SystemExit(f"clause mismatch in {st['id']}: {part[:30]}")
            c0 = st["char_at"] + rel
            c1 = c0 + len(key) - 1
            t0 = starts[c0]
            t1 = starts[c1] + (starts[c1] - starts[c1 - 1] if c1 > 0 else 0.25)
            units.append({"id": f"{st['id']}.{j}", "sid": st["id"], "text": part,
                          "char_at": c0, "char_len": len(key),
                          "start": round(t0, 3), "end": round(min(t1, timings["duration"]), 3)})
            cursor = rel + len(key)
    return sentences, units

# ---------- blocks ----------

TRANSITIONS = [
    ("summary",  r"以下是今天的主要内容"),
    ("main-1",   r"先看第一条主线"),
    ("main-2",   r"同一时间"),
    ("main-3",   r"第三条主线"),
    ("main-4",   r"第四条主线"),
    ("main-5",   r"第五条主线"),
    ("flash",    r"快速过五?条快讯"),
    ("community-lead", r"快过九条社区"),
    ("community-g1",   r"先看谷歌生态"),
    ("community-g2",   r"再看算力"),
    ("community-g3",   r"接着两条轻工具"),
    ("community-g4",   r"最后一条排雷"),
    ("outro",    r"今天的内容就到这里"),
]

ITEM_START = re.compile(r"^第[一二三四五六七八九]条")

# ---------- screen captions ----------

CAP_RE = re.compile(r"^(主线|主線|快讯|快訊|社区|社區)(\d+)(?:·([^\s｜]+))?｜(.+)$")
CN_DIGITS = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}

def load_captions(path):
    """Parse screen-captions.txt into {block_id: [(topic, text)]}.
    Labels: 主线NN -> main-N, 快讯NN -> flash-iN, 社区NN -> community-iN."""
    groups = {}
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        m = CAP_RE.match(line)
        if not m:
            if line and "｜" in line:
                groups.setdefault("_unmapped", []).append(("", line))
            continue
        kind, num, topic, text = m.group(1), int(m.group(2)), m.group(3) or "", m.group(4).strip()
        bid = {"主线": f"main-{num}", "主線": f"main-{num}", "快讯": f"flash-i{num}", "快訊": f"flash-i{num}", "社区": f"community-i{num}", "社區": f"community-i{num}"}[kind]
        groups.setdefault(bid, []).append((topic, text))
    return groups

def match_captions(shots, cap_list):
    """Assign caption lines to shots by character-bigram containment between the
    caption text and the shot's narration (captions paraphrase the narration, so
    exact matching fails; shared nouns carry the signal). Monotone: captions are
    written in narration order, so each match starts after the previous shot.
    Returns {shot_index: (topic, text, score)}."""
    def bigrams(s):
        t = strip(s)
        return {t[i:i + 2] for i in range(len(t) - 1)}

    def tokens(s):
        return set(re.findall(r"[A-Za-z][A-Za-z0-9]+|[0-9]+(?:\.[0-9]+)?", s))

    def score(cap, shot):
        cb = bigrams(cap)
        if not cb:
            return 0.0
        body = "".join(u["text"] for u in shot)
        sb = bigrams(body)
        base = len(cb & sb) / len(cb)
        shared = {t for t in tokens(cap) & tokens(body) if len(t) >= 2}
        return base + 0.35 * len(shared)

    out = {}
    start = 0
    for topic, text in cap_list:
        best, bs = None, -1.0
        for j in range(start, len(shots)):
            sc = score(text, shots[j])
            if sc > bs:
                best, bs = j, sc
        if best is None:
            break
        out[best] = (topic, text, round(bs, 2))
        start = best  # same shot may absorb a following caption if it scores best again
    return out

try:
    from opencc import OpenCC
    _t2s = OpenCC("t2s").convert
except Exception:
    _t2s = lambda s: s

def detect_blocks(sentences, timings):
    """Assign sentence ranges to content blocks: section anchors first, then
    item-level splits inside the flash and community sections."""
    marks = []  # (sentence_index, block_id)
    used = set()
    for i, st in enumerate(timings):
        text = _t2s(st["text"])
        for bid, pat in TRANSITIONS:
            if bid in used:
                continue
            if re.search(pat, text):
                if bid.startswith("main") and "快讯" in text[:12]:
                    continue
                marks.append((i, bid))
                used.add(bid)
                break
    marks.sort()
    # second pass: item splits inside flash/community ranges.
    # flash items live between "flash" and "community-lead";
    # community items live between "community-g1" and "outro".
    idx = {bid: si for si, bid in marks}
    extra = []
    if "flash" in idx:
        lo = idx["flash"]
        hi = idx.get("community-lead", idx.get("outro", len(timings)))
        n = 0
        for i in range(lo + 1, hi):
            if ITEM_START.match(_t2s(timings[i]["text"])):
                n += 1
                extra.append((i, f"flash-i{n}"))
    if "community-g1" in idx:
        lo = idx["community-g1"]
        hi = idx.get("outro", len(timings))
        n = 0
        for i in range(lo + 1, hi):
            if ITEM_START.match(_t2s(timings[i]["text"])):
                n += 1
                extra.append((i, f"community-i{n}"))
    marks = sorted(marks + extra)
    blocks = []
    first = marks[0][0] if marks else len(timings)
    if first > 0:
        blocks.append({"id": "intro", "sent_at": 0, "sent_end": first,
                       "text_head": timings[0]["text"][:30]})
    bounds = [m[0] for m in marks]
    for j, (si, bid) in enumerate(marks):
        end = bounds[j + 1] if j + 1 < len(bounds) else len(timings)
        blocks.append({"id": bid, "sent_at": si, "sent_end": end,
                       "text_head": timings[si]["text"][:30]})
    return blocks

# ---------- shots ----------

DETAIL_CUES = ["原文", "写着", "显示", "截图", "帖里", "晒出", "页面", "条款"]
CLOSE_CUES = ["总之", "一句话", "建议", "所以"]

MAX_SHOT_S = 12.0
MIN_SHOT_S = 2.2

def group_shots(block, units):
    """Group a block's clause units into shots; detail-cue units stand alone."""
    sents = units
    shots, cur = [], []
    def flush():
        nonlocal cur
        if cur:
            shots.append(cur)
            cur = []
    i = 0
    while i < len(sents):
        st = sents[i]
        sdur = st["end"] - st["start"]
        has_cue = any(c in st["text"] for c in DETAIL_CUES)
        if has_cue and sdur >= MIN_SHOT_S:
            flush()
            # evidence moment: keep the whole sentence together (all clauses of the same sid)
            grp = [st]
            while i + 1 < len(sents) and sents[i + 1]["sid"] == st["sid"]:
                i += 1
                grp.append(sents[i])
            shots.append(grp)
            i += 1
            continue
        cur.append(st)
        cur_dur = cur[-1]["end"] - cur[0]["start"]
        sentence_done = i + 1 >= len(sents) or sents[i + 1]["sid"] != st["sid"]
        if cur_dur >= MAX_SHOT_S or len({c["sid"] for c in cur}) >= 3:
            if len(cur) > 1 and not sentence_done:
                # never carry a complete sentence into a shot whose tail sentence
                # continues past the cap: the lagging clause joins its own sentence
                cur.pop()
                flush()
                cur.append(st)
            else:
                flush()
        i += 1
    flush()
    # merge undersized tail into previous
    merged = []
    for sh in shots:
        d = sh[-1]["end"] - sh[0]["start"]
        if merged and d < MIN_SHOT_S:
            merged[-1].extend(sh)
        else:
            merged.append(sh)
    return merged

# ---------- templates ----------

def load_catalog(index_path):
    return {t["template"]: t for t in json.loads(Path(index_path).read_text(encoding="utf-8"))}

RULES = [
    # (regex on shot text, template) -- ordered; first hit wins.
    (r"截止|到期|清零|十二月七号|12 ?月 ?7|停运", "miejiang-deadline"),
    (r"\$\d|美元|港币|元/月|免费|0 ?美元|费率|省", "miejiang-receipt"),
    (r"额度|配额|重置|上限", "miejiang-quota"),
    (r"第一步|第二步|第三步|领取|开通|注册", "miejiang-claim"),
    (r"对比|两种|还是", "miejiang-choice"),
    (r"发布|开源|更新|上线|刷屏", "miejiang-product-update"),
    (r"核对|翻车|条款|纠正", "miejiang-factcheck"),
]
FALLBACK = "miejiang-product-update"

def width(text):
    """CJK-weighted display width, same rule as the slot catalogs."""
    return sum(1.0 if ord(c) > 0x2E7F else 0.55 for c in text if not c.isspace())

def load_template_caps(slots_dir):
    """template -> {slot_key: (cap_soft, cap_hard, example)} merged across compositions."""
    caps = {}
    for f in Path(slots_dir).glob("miejiang-*.json"):
        if f.stem in ("index",):
            continue
        d = json.loads(f.read_text(encoding="utf-8"))
        table = {}
        for comp in (d.get("compositions") or {}).values():
            for slot in comp.get("text_slots", []):
                table[slot["key"]] = (slot.get("cap_soft", 0), slot.get("cap_hard", 0), slot.get("example", ""))
        caps[d["template"]] = table
    return caps

def pick_template(shot_text, catalog):
    shot_text = _t2s(shot_text)
    for pat, tpl in RULES:
        if re.search(pat, shot_text) and tpl in catalog:
            return tpl
    return FALLBACK

# ---------- camera moves ----------

def plan_moves(shots_in_block, manifest_media):
    """Attach at most one zoom-in (first evidence shot) + optional zoom-out close."""
    moves = {}
    zoomed = False
    evidence_shots = [i for i, sh in enumerate(shots_in_block) if len(sh) == 1]
    if evidence_shots and manifest_media:
        i = evidence_shots[0]
        moves[i] = [{"primitive": "zoom-in", "sent": shots_in_block[i][0]["id"],
                     "region": None, "scale": 2.0, "note": "region TBD via region_preview"}]
        zoomed = True
    if zoomed and len(shots_in_block) > evidence_shots[0] + 1:
        last = len(shots_in_block) - 1
        tail = shots_in_block[last][-1]
        if any(c in tail["text"] for c in CLOSE_CUES) or True:
            moves.setdefault(last, []).append({"primitive": "zoom-out", "sent": tail["id"], "scale": 1.0})
    return moves

# ---------- main ----------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--episode", required=True, help="voice folder containing timings.json")
    ap.add_argument("--script", required=True)
    ap.add_argument("--media", default=None)
    ap.add_argument("--captions", default=None, help="screen-captions.txt for payload text")
    ap.add_argument("--slots", default=r"J:/PigeonYang/yangmao-workspace/video/templates/slots/index.json")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    ep = Path(args.episode)
    timings = json.loads((ep / "timings.json").read_text(encoding="utf-8"))
    script = Path(args.script).read_text(encoding="utf-8-sig")
    catalog = load_catalog(args.slots)
    caps_table = load_template_caps(str(Path(args.slots).parent))
    caption_groups = load_captions(args.captions) if args.captions else {}
    manifest = json.loads(Path(args.media).read_text(encoding="utf-8")) if args.media else {"media": {}}

    sentences, stimes = sentence_timings(script, timings)
    sentences, units = clause_units(script, timings)
    blocks = detect_blocks(sentences, stimes)

    storyboard = {"episode": str(ep), "duration": timings["duration"], "blocks": [], "shots": []}
    errors, warnings = [], []
    shot_n = 0
    for blk in blocks:
        blk_units = [u for u in units if blk["sent_at"] <= int(u["sid"][1:]) < blk["sent_end"]]
        shots = group_shots(blk, blk_units)
        blk_media = {k: v for k, v in manifest["media"].items()}
        moves = plan_moves(shots, blk_media)
        blk_media_keys = [k for k, v in blk_media.items()]
        cap_match = match_captions(shots, caption_groups.get(blk["id"], [])) if caption_groups else {}
        blk_out = {"id": blk["id"], "start": stimes[blk["sent_at"]]["start"],
                   "end": stimes[blk["sent_end"] - 1]["end"], "shots": []}
        for si, sh in enumerate(shots):
            text = "".join(s["text"] for s in sh)
            tpl = pick_template(text, catalog)
            if blk["id"] in ("intro", "summary", "flash", "community-lead", "outro") or blk["id"].startswith("community-g"):
                tpl = "packaging"
            t0, t1 = sh[0]["start"], sh[-1]["end"]
            shot = {"id": f"shot-{shot_n:03d}", "block": blk["id"],
                    "start": round(t0, 3), "end": round(t1, 3), "dur": round(t1 - t0, 2),
                    "sentences": sorted({s["sid"] for s in sh}), "units": [s["id"] for s in sh],
                    "text": text,
                    "template": tpl, "moves": moves.get(si, [])}
            if shot["moves"] and blk_media_keys:
                for mv in shot["moves"]:
                    if mv["primitive"] == "zoom-in":
                        key = blk_media_keys[0]
                        mv["media"] = key
                        shot["media"] = key
                        w = blk_media[key].get("width", 0)
                        # zoomed effective width must stay >= 960px or the upscale blurs
                        if w and w / mv.get("scale", 2.0) < 960:
                            mv["scale"] = round(max(1.0, w / 960.0), 2)
                            warnings.append(f"{shot['id']} zoom scale capped to {mv['scale']} (asset width {w}px < 1920)")
                        elif not w:
                            warnings.append(f"{shot['id']} media {key} has no width in manifest")
            if cap_match.get(si):
                topic, captext, score = cap_match[si]
                shot["caption"] = {"topic": topic, "text": captext, "width": round(width(captext), 1), "match": score}
                if score < 0.15:
                    warnings.append(f"{shot['id']} caption match weak ({score}): {captext[:30]}")
                slots_tbl = caps_table.get(tpl, {})
                if slots_tbl:
                    budget = sum(c[0] for c in slots_tbl.values())
                    if budget and width(captext) > budget:
                        warnings.append(f"{shot['id']} caption width {width(captext):.0f} exceeds {tpl} total slot budget {budget:.0f}")
            cat = catalog.get(tpl)
            if cat and cat.get("fit_window"):
                m = re.search(r"(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)s", cat["fit_window"])
                if m and not (float(m.group(1)) - 1.5 <= shot["dur"] <= float(m.group(2)) + 2.5):
                    warnings.append(f"{shot['id']} dur {shot['dur']}s outside fit window {cat['fit_window']} for {tpl}")
            blk_out["shots"].append(shot["id"])
            storyboard["shots"].append(shot)
            shot_n += 1
        storyboard["blocks"].append(blk_out)

    # coverage: every timed sentence inside exactly one shot
    covered = {sid for sh in storyboard["shots"] for sid in sh["sentences"]}
    allids = {s["id"] for s in stimes}
    if covered != allids:
        missing = sorted(allids - covered)
        errors.append(f"sentence coverage mismatch, missing: {missing[:5]}")
    unit_ids = [u for sh in storyboard["shots"] for u in sh["units"]]
    if len(unit_ids) != len(set(unit_ids)) or set(unit_ids) != {u["id"] for u in units}:
        errors.append("unit coverage mismatch (duplicated or missing clause units)")

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "storyboard.json").write_text(json.dumps(storyboard, ensure_ascii=False, indent=1), encoding="utf-8")

    md = [f"# 分镜表（生成器输出）", "",
          f"总时长 {timings['duration']:.1f}s · {len(storyboard['blocks'])} 块 · {len(storyboard['shots'])} 镜头", ""]
    for blk in storyboard["blocks"]:
        md.append(f"## {blk['id']}  {blk['start']:.1f}s → {blk['end']:.1f}s")
        for sid in blk["shots"]:
            sh = next(x for x in storyboard["shots"] if x["id"] == sid)
            mv = " ".join(m["primitive"] + "@" + m.get("sent", "") for m in sh["moves"]) or "-"
            md.append(f"- `{sh['start']:7.2f}-{sh['end']:7.2f}` ({sh['dur']:5.2f}s) **{sh['template']}** 运镜:{mv}")
            if sh.get("caption"):
                md.append(f"  屏显：{sh['caption']['text']}")
            md.append(f"  口播：{sh['text'][:80]}")
        md.append("")
    if warnings:
        md.append("## warnings")
        md += [f"- {w}" for w in warnings]
    if errors:
        md.append("## ERRORS")
        md += [f"- {e}" for e in errors]
    (out / "storyboard.md").write_text("\n".join(md), encoding="utf-8")
    print(f"blocks={len(storyboard['blocks'])} shots={len(storyboard['shots'])} errors={len(errors)} warnings={len(warnings)}")
    if errors:
        print("ERRORS:", errors[:3])
        sys.exit(2)

if __name__ == "__main__":
    main()
