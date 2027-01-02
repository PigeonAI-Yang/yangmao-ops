"""Fixed daily production after aligned narration. No episode code or manual cut times."""
import argparse
import hashlib
import json
import math
import os
import re
import subprocess
import sys
from datetime import date
from pathlib import Path

import assemble_daily as assembly
from common import build_captions, caption_texts, chars, validate_captions
from openmotion_daily_gate import fingerprint, probe_video
from screen_copy_gate import parse_caption_rows
from verify_render_input import verify

HERE = Path(__file__).resolve().parent
ASSETS_ROOT = Path("J:/PigeonYang/yangmao-assets/daily-video-assets")
REQUIRED_COVERS = (
    ("cover-16x9.png", (16, 9), 1920, 1080, True),
    ("cover-4x3.png",  (4, 3),  1200, 900,  False),
    ("cover-3x4.png",  (3, 4),  900,  1200, False),
    ("cover-9x16.png", (9, 16), 900,  1600, False),
)
YOUTUBE_COVER_MAX_BYTES = 2 * 1024 * 1024
SCANNER = HERE/"flashscan.py"
TOOLS = [HERE / name for name in (
    "daily_run.py", "daily_picture.py", "assemble_daily.py", "openmotion_packaging.py",
    "openmotion_summary.py", "openmotion_daily_gate.py", "check_packaging_cues.py",
    "daily_storyboard.py", "daily_visual_check.py", "screen_copy_gate.py", "common.py",
    "verify_render_input.py", "caption_transcribe.py", "render-edition.mjs")] + [SCANNER]
LOCK = HERE / "daily-tools.sha256.json"
PACKAGING = [assembly.MASTER / name for name in (
    "index.html","daily.css","compositions/opening-animation.html","compositions/masthead.html",
    "compositions/summary-to-body.html","compositions/savings-to-news.html"
)] + [assembly.T / name for name in (
    "miejiang-summary/compositions/summary.html","miejiang-summary/motion.css",
    "miejiang-summary/daily-masthead.css","miejiang-ppt-mid/compositions/masthead.html",
    "miejiang-ppt-mid/daily-masthead.css","miejiang-find/motion.css",
    "miejiang-find/compositions/terminal.html","miejiang-find/compositions/outro.html",
    "miejiang-find/compositions/outro-paper.html","miejiang-find/compositions/outro-orbit.html"
)] + [Path("G:/Yangmao-Media/video/2026-11-24-daily/openmotion-short-reminders/compositions/summary-stage.html"),
     Path("G:/Yangmao-Media/video/fixed-opening-105/joined.wav")]


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def protected_inputs():
    for p in TOOLS + PACKAGING:
        key = p.name if p in TOOLS else p.as_posix().removeprefix(assembly.R.as_posix()+"/")
        if p.suffix == ".wav":
            yield key, digest(p)
        else:
            yield key, hashlib.sha256(p.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def check_tools():
    expected = assembly.read(LOCK)
    changed = [key for key, value in protected_inputs() if expected.get(key)!=value]
    require(not changed, f"生产工具变化：{changed}。停止制作，另行申请维护授权。")


def split_frames(a, z, cues):
    # Same nearest-caption cut policy as the accepted 12-15 plan.
    # A signed section opener can be shorter than two seconds; keep it as one
    # shot at 1.5 seconds, and only reject segments too short to read.
    require(z-a >= 45, f"正文不足一点五秒：{a}–{z}")
    count = max((z-a+134)//135, round((z-a)/98))
    cuts = [a]
    for j in range(1, count):
        target = round(a+j*(z-a)/count)
        low = max(cuts[-1]+66, z-(count-j)*130)
        high = min(cuts[-1]+130, z-(count-j)*66)
        near = min((t for t in cues if low <= t <= high), key=lambda t: abs(t-target), default=target)
        cuts.append(max(low, min(high, near if abs(near-target) <= 15 else target)))
    return cuts+[z]


def captions_key_for_para(para, first_body_para):
    """Return the signed content key; para 1 is the cross-topic teaser."""
    if para == 1:
        return "摘要"
    if para >= first_body_para:
        return f"主线{para - first_body_para + 1:02}"
    return ""


def layout(plan, timing, budget):
    require(plan.get("closing_sections") == ["tools", "community"] and
            timing["key"] == budget["alignment_key"], "快切结构或配音时钟不匹配")
    frames = budget["caption_frames"]
    ps = plan["paragraphs"]
    captions = timing["captions"]
    require(len(frames) == len(captions) == len(plan["caption_display"]), "字幕数不一致")
    closing_start = len(ps) - 3
    first_body_para = min((span["para"] for span in budget["editorial_spans"]
                           if span["para"] < closing_start), default=2)
    shots = []
    for span in budget["editorial_spans"]:
        a, z, para = span["first"], span["stop"], span["para"]
        sentence = span["sentence"]
        closing = para >= len(ps)-3
        cuts = [a,z] if sentence else split_frames(a,z,frames)
        for j,(x,y) in enumerate(zip(cuts,cuts[1:])):
            if closing:
                speech = sentence or ps[para].splitlines()[0]
            else:
                speech = "".join(c["text"] for i,c in enumerate(captions)
                                 if frames[i] < y and (i+1 == len(frames) or frames[i+1] > x)
                                 and chars(c["text"]) in chars(ps[para]))
            require(chars(speech) and chars(speech) in chars(ps[para]), f"第 {para} 段语句未对齐：{speech}")
            row = dict(id=f"story-{len(shots)+1:03}", template="editorial-body",
                       para=para, step=j, count=len(cuts)-1, start=x/30, end=y/30,
                       duration=(y-x)/30, spoken=speech, needle=chars(speech) if sentence else chars(speech)[:14],
                       fields={}, captions_key="")
            if sentence:
                row.update(closing_sentence=sentence, media=span["media"], focus=Path(span["media"]).stem)
            elif closing:
                title = "免费实用工具" if para == len(ps)-3 else "社区资讯和福利"
                row.update(section=title, items=len(ps[para].splitlines())-1, focus=title)
            else:
                row["captions_key"] = captions_key_for_para(para, first_body_para)
                require(row["captions_key"], f"第 {para} 段没有已签发的主线归属")
            shots.append(row)
    return shots


_HANT_KEY_TRANS = str.maketrans("線訊覽資區開頭鉤場", "线讯览资区开头钩场")


def normalize_signed_key(key):
    return str(key).translate(_HANT_KEY_TRANS)


def signed_rows(folder):
    def rows(name):
        parsed = parse_caption_rows(assembly.file(folder/name))
        require(parsed, f"{name}: 屏显解析为空（支持「主线01｜内容」或「[主线01] 内容 + · 要点」）")
        return parsed
    cn_rows, tw_rows = rows("screen-captions.txt"), rows("screen-captions-zh-hant.txt")
    require(len(cn_rows) == len(tw_rows),
            f"简繁屏显行数不一致：简体 {len(cn_rows)} 行 vs 繁体 {len(tw_rows)} 行")
    return list(zip(cn_rows, tw_rows, strict=True))


def compose(shots, choices, rows, sources):
    """画面表编排校验。五种镜头 kind，每个 kind 有自己的键白名单；
    屏显文字只能逐字来自签发 screen-captions，素材只能来自签发清单。"""
    require(set(choices) == {s["id"] for s in shots if not s.get("section")}, "画面编号缺失或多余")
    used = set()
    text_keys = {"kind", "line", "focus", "hant"}

    def signed_line(sid, s, item, number):
        require(type(number) is int and 1 <= number <= len(rows), f"{sid}: 无效屏显行")
        (key, cn), (twkey, tw) = rows[number-1]
        require(key == s["captions_key"] and normalize_signed_key(twkey) == key,
                f"{sid}: 屏显行不属于本条目（{key} ≠ {s['captions_key']}）或简繁错位")
        focus, hant = item.get("focus"), item.get("hant")
        if focus is None or hant is None:
            return cn, tw, None
        for phrase, text in ((focus, cn), (hant, tw)):
            require(isinstance(phrase, str) and phrase.strip() and phrase in text,
                    f"{sid}: 重点不在签发原文")
        return cn, tw, (focus, hant)

    def apply_text(sid, s, cn, tw, focus_pair):
        if focus_pair:
            focus, hant = focus_pair
            l, u = cn.index(focus), tw.index(hant)
            s.update(fields={"detail": cn}, focus=focus, span=[l, l+len(focus)],
                     signed_hant=[tw, u, u+len(hant), hant])
        else:
            s.update(fields={"detail": cn}, focus=None, span=None)

    def media_allowed(sid, s, path):
        if s["captions_key"] == "摘要":
            allowed = [p for paths in sources.values() for p in paths]
        else:
            allowed = sources.get(s["captions_key"], [])
        require(path in allowed, f"{sid}: 素材不属于本条主线或签发清单并集")

    for s in shots:
        sid = s["id"]
        if s.get("section"):
            # 分段卡是结构性转场屏：无签发屏显行，渲染为纯文字卡，
            # 屏显内容只有程序化小标（focus=栏目名，结构性豁免）。
            s.update(kind="text", rationale=s["section"], visual_evidence=s["section"])
            continue
        item = choices[sid]
        kind = item.get("kind")
        if kind is None:
            kind = "crop" if (s.get("closing_sentence") or "source" in item) else "text"
        require(kind in {"crop", "split", "text", "video", "scene"}, f"{sid}: 未知镜头形态 {kind!r}")
        s["kind"] = kind

        if s.get("closing_sentence"):
            # 快切句：签发媒体与时钟固定，画面形态仍归剪辑师（crop 全幅 / split 图文）。
            require(kind in ("crop", "split"), f"{sid}: 快切句只允许 crop/split")
            require("source" not in item or item["source"] == s["media"], f"{sid}: 快切媒体由签发清单固定")
            s.setdefault("focus", Path(s["media"]).stem)

        if kind in ("crop", "split"):
            allowed_keys = {"kind", "crop", "layout"} | ({"source"} if not s.get("closing_sentence") else {"line", "focus", "hant"})
            if kind == "split" and not s.get("closing_sentence"):
                allowed_keys |= {"line", "focus", "hant"}
            require(set(item) <= allowed_keys, f"{sid}: {kind} 多余键 {sorted(set(item)-allowed_keys)}")
            if not s.get("closing_sentence"):
                require("source" in item, f"{sid}: {kind} 需要 source")
                media_allowed(sid, s, item["source"])
                s.update(media=item["source"], focus=Path(item["source"]).stem)
            if kind == "crop":
                crop = item.get("crop")
                require(isinstance(crop, list) and len(crop) == 3 and
                        all(type(v) in (int, float) for v in crop) and
                        0 <= crop[0] <= 1 and 0 <= crop[1] <= 1 and 0 < crop[2] <= 3,
                        f"{sid}: 取景参数无效（x/y 归一化 0-1，zoom 放大倍数 0-3）")
                s["crop"] = crop
            else:
                layout_opts = item.get("layout") or {}
                require(isinstance(layout_opts, dict) and set(layout_opts) <= {"side", "ratio", "fit", "pos"},
                        f"{sid}: split layout 只允许 side/ratio/fit/pos")
                s["layout"] = layout_opts
                s.setdefault("crop", [0.5, 0.5, 1])
            if "line" in item:
                cn, tw, pair = signed_line(sid, s, item, item["line"])
                apply_text(sid, s, cn, tw, pair)
                used.add(item["line"])
            elif kind == "split" and not s.get("closing_sentence"):
                raise ValueError(f"{sid}: split 需要 line 指定签发屏显行")

        elif kind == "text":
            require(set(item) <= text_keys, f"{sid}: text 多余键 {sorted(set(item)-text_keys)}")
            require("line" in item, f"{sid}: text 需要 line")
            cn, tw, pair = signed_line(sid, s, item, item["line"])
            apply_text(sid, s, cn, tw, pair)
            used.add(item["line"])

        elif kind == "video":
            allowed_keys = {"kind", "source", "line", "focus", "hant", "media_start", "rate", "layout"}
            require(set(item) <= allowed_keys, f"{sid}: video 多余键 {sorted(set(item)-allowed_keys)}")
            require("source" in item, f"{sid}: video 需要 source")
            media_allowed(sid, s, item["source"])
            media = item["source"]
            require(Path(media).suffix.lower() in (".mp4", ".webm", ".mov", ".m4v"),
                    f"{sid}: video 形态需要演示视频文件，拿到的是 {Path(media).suffix}")
            require(not s.get("closing_sentence"), f"{sid}: 快切句不可用 video（媒体由签发固定）")
            s.update(media=media, focus=Path(media).stem)
            if "media_start" in item:
                require(type(item["media_start"]) in (int, float) and item["media_start"] >= 0,
                        f"{sid}: media_start 无效")
                s["media_start"] = float(item["media_start"])
            if "rate" in item:
                require(type(item["rate"]) in (int, float) and 0.5 <= item["rate"] <= 3.0,
                        f"{sid}: rate 超出 0.5-3.0")
                s["rate"] = float(item["rate"])
            layout_opts = item.get("layout") or {}
            require(isinstance(layout_opts, dict) and set(layout_opts) <= {"fit"}, f"{sid}: video layout 只允许 fit")
            s["layout"] = layout_opts
            s.setdefault("crop", [0.5, 0.5, 1])
            if "line" in item:
                cn, tw, pair = signed_line(sid, s, item, item["line"])
                apply_text(sid, s, cn, tw, pair)
                used.add(item["line"])

        elif kind == "scene":
            allowed_keys = {"kind", "file", "lines", "scene_media", "source"}
            require(set(item) <= allowed_keys, f"{sid}: scene 多余键 {sorted(set(item)-allowed_keys)}")
            require("file" in item and isinstance(item["file"], str), f"{sid}: scene 需要 file")
            require(not s.get("closing_sentence"), f"{sid}: 快切句不可用 scene")
            scene_file = Path(item["file"])
            require(scene_file.is_file(), f"{sid}: 场景文件不存在 {scene_file}")
            s["file"] = str(scene_file.resolve())
            lines_declared = item.get("lines") or []
            require(isinstance(lines_declared, list) and lines_declared and
                    all(type(n) is int and 1 <= n <= len(rows) for n in lines_declared),
                    f"{sid}: scene 必须声明引用的屏显行 lines")
            corpus, corpus_tw = [], []
            for n in lines_declared:
                (key, cn), (twkey, tw) = rows[n-1]
                require(key == s["captions_key"], f"{sid}: scene 引用了跨条目屏显行 {key}")
                corpus.append(cn)
                corpus_tw.append(tw)
                used.add(n)
            s["scene_lines"] = corpus
            s["scene_lines_hant"] = corpus_tw
            scene_media = item.get("scene_media") or []
            require(isinstance(scene_media, list) and all(isinstance(x, str) for x in scene_media),
                    f"{sid}: scene_media 必须是路径列表")
            for media_path in scene_media:
                media_allowed(sid, s, str(Path(media_path).resolve()) if Path(media_path).is_absolute() else media_path)
            s["scene_media"] = [str(Path(x).resolve()) for x in scene_media]
            if "source" in item:
                media_allowed(sid, s, item["source"])
                s.update(media=item["source"])
            s.setdefault("focus", scene_file.stem)
            s.setdefault("crop", [0.5, 0.5, 1])
            s.update(fields={"detail": "\n".join(corpus[:1])}, focus=s["focus"], span=None)

        if not s.get("focus"):
            # 无显式焦点的文字镜头退回条目标签（结构性元数据，屏显豁免）；
            # 空焦点本身是合法设计（平铺逐字文案），只影响排版强弱。
            s["focus"] = s.get("captions_key") or sid
        s["rationale"] = s["visual_evidence"] = s["focus"] + "：" + s["spoken"]

    shown_keys = {s["captions_key"] for s in shots if s.get("media") or s.get("file")}
    required_keys = {key for (key, _), _ in rows if key.startswith("主线")}
    missing_sources = required_keys - shown_keys
    require(not missing_sources, f"主线条目无任何实证画面：{sorted(missing_sources)}")
    return shots


def inventory(folder):
    result = {}
    entries = assembly._manifest_media_entries(
        folder/"画面素材清单.md", kinds={"主线","快讯","工具","速览","社区"}, allow_duplicates=True)
    for (kind, number), paths in entries.items():
        for value in paths if isinstance(paths, list) else [paths]:
            path = Path(value).resolve()
            require(path.is_file(),f"缺图，报 CEO：{path}")
            result.setdefault(f"{kind}{number:02}",[]).append(str(path))
    return result


def project_fps(project):
    index = project / "index.html"
    require(index.is_file(), f"sample-shots 缺少工程 index.html：{index}")
    match = re.search(r'data-fps="(\d+)"', index.read_text(encoding="utf-8-sig"))
    require(match, f"sample-shots 无法从工程 index.html 读取 data-fps：{index}")
    fps = int(match.group(1))
    require(fps > 0, f"sample-shots 工程 fps 无效：{fps}")
    return fps


def round_timeline_frame(seconds, fps):
    return int(math.floor(seconds * fps + 0.5))


def sample_shot_plan(project, guide_path=None):
    project = Path(project)
    guide_path = Path(guide_path) if guide_path else project.parent / "guide.json"
    timeline_path = project / "timeline.json"
    require(guide_path.is_file(), f"sample-shots 缺少 guide.json：{guide_path}")
    require(timeline_path.is_file(), f"sample-shots 缺少 timeline.json：{timeline_path}")
    fps = project_fps(project)
    guide = assembly.read(guide_path)
    timeline = assembly.read(timeline_path)
    guide_shots = guide.get("shots")
    timeline_shots = timeline.get("shots")
    require(isinstance(guide_shots, list) and bool(guide_shots), f"sample-shots guide.json 没有 shots：{guide_path}")
    require(isinstance(timeline_shots, list) and bool(timeline_shots), f"sample-shots timeline.json 没有 shots：{timeline_path}")
    by_id = {row.get("shot") or row.get("id"): row for row in timeline_shots if row.get("shot") or row.get("id")}
    rows = []
    for ordinal, guide_row in enumerate(sorted(guide_shots, key=lambda row: (row.get("start", 0), row.get("id") or row.get("shot") or "")), 1):
        shot_id = guide_row.get("id") or guide_row.get("shot")
        require(isinstance(shot_id, str) and shot_id.strip(), f"sample-shots guide.json 第 {ordinal} 镜缺少 id")
        timeline_row = by_id.get(shot_id)
        require(timeline_row is not None, f"sample-shots guide 镜头不在 timeline.json：{shot_id}")
        for field in ("start", "end"):
            require(type(guide_row.get(field)) in (int, float) and type(timeline_row.get(field)) in (int, float),
                    f"sample-shots {shot_id} 缺少数值 {field}")
            require(abs(float(guide_row[field]) - float(timeline_row[field])) <= 0.002,
                    f"sample-shots {shot_id} guide/timeline {field} 不一致：{guide_row[field]} vs {timeline_row[field]}")
        start, end = float(timeline_row["start"]), float(timeline_row["end"])
        require(end > start, f"sample-shots {shot_id} 时间区间无效：{start}–{end}")
        start_exact, end_exact = start * fps, end * fps
        start_frame, end_frame = round(start_exact), round(end_exact)
        require(abs(start_exact - start_frame) <= 0.002 and abs(end_exact - end_frame) <= 0.002,
                f"sample-shots {shot_id} timeline 边界不在工程帧网格上：{start}–{end} @ {fps}fps")
        mid_sec = (start + end) / 2
        frame = round_timeline_frame(mid_sec, fps)
        rows.append({
            "shot": shot_id,
            "ordinal": ordinal,
            "start": start,
            "end": end,
            "mid_sec": mid_sec,
            "fps": fps,
            "frame": frame,
            "timeline_start_frame": int(start_frame),
            "timeline_end_frame": int(end_frame),
            "spoken": timeline_row.get("spoken") or guide_row.get("spoken") or "",
        })
    return {"project": str(project), "guide": str(guide_path), "fps": fps, "shots": rows}


def sample_shots(project, output, workers=2, guide=None):
    project = Path(project)
    output = Path(output)
    require(type(workers) is int and workers >= 1, f"sample-shots workers 必须是正整数：{workers}")
    plan = sample_shot_plan(project, guide)
    frames = [row["frame"] for row in plan["shots"]]
    first_frame, last_frame = min(frames), max(frames) + 1
    workers = min(workers, last_frame - first_frame)
    spans = []
    for slot in range(workers):
        start = first_frame + math.floor((last_frame - first_frame) * slot / workers)
        stop = first_frame + math.floor((last_frame - first_frame) * (slot + 1) / workers)
        spans.append((start, stop))
    render_dir = output / "rendered-parts"
    frames_dir = output / "frames"
    render_dir.mkdir(parents=True, exist_ok=True)
    frames_dir.mkdir(parents=True, exist_ok=True)
    spans_arg = ",".join(f"{start}:{stop}" for start, stop in spans)
    subprocess.run(["node", str(HERE / "render-edition.mjs"), str(project), str(render_dir), spans_arg,
                    str(first_frame), str(workers), "full"], check=True)
    for row in plan["shots"]:
        slot = next((index for index, (start, stop) in enumerate(spans) if start <= row["frame"] < stop), None)
        require(slot is not None, f"sample-shots 帧号不在渲染区间内：{row['shot']} frame {row['frame']}")
        part = render_dir / f"part-{slot}.mp4"
        require(part.is_file(), f"sample-shots 渲染器未产出：{part}")
        local_frame = row["frame"] - spans[slot][0]
        target = frames_dir / f"{row['ordinal']:03d}-{row['shot']}-f{row['frame']}.jpg"
        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(part), "-vf", f"select=eq(n\\,{local_frame})",
                        "-vframes", "1", str(target)], check=True)
        require(target.is_file() and target.stat().st_size > 0, f"sample-shots 抽帧失败：{target}")
        row["image"] = str(target)
        row["span"] = list(spans[slot])

    from PIL import Image, ImageDraw
    thumb_width, label_height, columns = 480, 44, 3
    tiles = []
    for row in plan["shots"]:
        with Image.open(row["image"]) as source:
            image = source.convert("RGB")
        ratio = thumb_width / image.width
        image = image.resize((thumb_width, max(1, round(image.height * ratio))))
        tile = Image.new("RGB", (thumb_width, image.height + label_height), "white")
        tile.paste(image, (0, label_height))
        draw = ImageDraw.Draw(tile)
        draw.text((8, 5), f"{row['shot']}  {row['mid_sec']:.3f}s", fill="black")
        draw.text((8, 24), f"frame {row['frame']} @ {row['fps']}fps", fill="black")
        tiles.append(tile)
    cell_height = max(tile.height for tile in tiles)
    rows_count = math.ceil(len(tiles) / columns)
    sheet = Image.new("RGB", (columns * thumb_width, rows_count * cell_height), "#dddddd")
    for index, tile in enumerate(tiles):
        sheet.paste(tile, ((index % columns) * thumb_width, (index // columns) * cell_height))
    contact_sheet = output / "sample-shots-contact-sheet.jpg"
    sheet.save(contact_sheet, quality=92)
    report = {**plan, "output": str(output), "spans": [list(span) for span in spans],
              "workers": workers, "contact_sheet": str(contact_sheet)}
    assembly.write(output / "sample-shots.json", report)
    print(json.dumps({"contact_sheet": str(contact_sheet), "shots": len(plan["shots"]), "fps": plan["fps"]}, ensure_ascii=False))
    return contact_sheet


def gate(stage, project, *args):
    subprocess.run([sys.executable,"-X","utf8",str(HERE/"openmotion_daily_gate.py"),
                    stage,str(project),*map(str,args)], check=True,
                   env={**os.environ,"RENDER_BROWSER_GPU_MODE":"hardware"})


def completed(video, project_hash, kind):
    receipt = video.with_suffix(".openmotion.json")
    if not video.exists() and not receipt.exists():
        return False
    require(video.is_file() and receipt.is_file(), f"输出或回执不完整：{video}")
    record = assembly.read(receipt)
    require(record["project_sha256"]==project_hash and record[kind+"_sha256"]==digest(video),
            f"不能复用不匹配的输出：{video}")
    return True


def inputs(design,voice,frozen):
    files = [design,voice/"episode.json",voice/"timings.json",LOCK]
    files += [frozen/n for n in ("script.txt","screen-captions.txt","screen-captions-zh-hant.txt","画面素材清单.md")]
    supplement = frozen/"画面素材清单-机器令牌增补.md"
    if supplement.exists():
        files.append(supplement)
    presentation = design.with_name("presentation.json")
    if presentation.exists():
        files.append(presentation)
    return {p.name:digest(p) for p in files}


def _resolve_cover_file(directory, canonical_name):
    stem = Path(canonical_name).stem
    for name in (canonical_name, f"{stem}-zh-hans.png"):
        candidate = directory / name
        if candidate.is_file():
            return candidate
    return None


def _check_cover_image(path, ratio, min_w, min_h, exact_size):
    from PIL import Image
    with Image.open(path) as im:
        w, h = im.size
    rw, rh = ratio
    if exact_size:
        require((w, h) == (min_w, min_h),
                f"{path.name} 尺寸必须为 {min_w}×{min_h}，实测 {w}×{h}")
    else:
        require(w >= min_w and h >= min_h,
                f"{path.name} 分辨率过低（至少 {min_w}×{min_h}），实测 {w}×{h}")
        require(abs(w * rh - h * rw) <= max(rw, rh) * 2,
                f"{path.name} 长宽比不符合 {rw}:{rh}，实测 {w}×{h}")
    return w, h


def _ensure_youtube_jpeg(src_path, dst_path):
    from PIL import Image
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(src_path) as im:
        w, h = im.size
        require(abs(w * 9 - h * 16) <= 32, f"YouTube 缩略图长宽比不符合 16:9，实测 {w}×{h}")
        if im.format == "JPEG" and src_path.stat().st_size <= YOUTUBE_COVER_MAX_BYTES:
            if src_path.resolve() != dst_path.resolve():
                assembly.copy(src_path, dst_path)
            return dst_path
        rgb = im.convert("RGB")
        for quality in (92, 88, 84, 80, 75, 70):
            rgb.save(dst_path, format="JPEG", quality=quality, optimize=True, progressive=True)
            if dst_path.stat().st_size <= YOUTUBE_COVER_MAX_BYTES:
                return dst_path
        raise ValueError(f"YouTube 缩略图压缩后仍超过 2MB：{dst_path}")


def sync_and_verify_cover_set(day, frozen, dest, covers_dir=None):
    """硬门禁：自动整套同步并校验四比例封面(16x9/4x3/3x4/9x16)与 YouTube-繁中 真 JPEG 缩略图。"""
    dest.mkdir(parents=True, exist_ok=True)
    source_dir = None
    if covers_dir:
        source_dir = Path(covers_dir)
        require(source_dir.is_dir(), f"指定的封面目录不存在：{source_dir}")
        for canonical, *_ in REQUIRED_COVERS:
            src = _resolve_cover_file(source_dir, canonical)
            if src is not None:
                target = dest / canonical
                if src.resolve() != target.resolve():
                    assembly.copy(src, target)
    else:
        all_in_dest = all((dest / canonical).is_file() for canonical, *_ in REQUIRED_COVERS)
        if not all_in_dest:
            for cand in (ASSETS_ROOT / day / "covers", frozen / "images", frozen / "covers"):
                if cand.is_dir() and _resolve_cover_file(cand, "cover-16x9.png") is not None:
                    source_dir = cand
                    break
            if source_dir is not None:
                src_16x9 = _resolve_cover_file(source_dir, "cover-16x9.png")
                dest_16x9 = dest / "cover-16x9.png"
                if dest_16x9.is_file() and digest(dest_16x9) != digest(src_16x9):
                    raise ValueError(
                        f"delivery/cover-16x9.png 与正式封面源目录 {source_dir} 的 cover-16x9.png 哈希不一致；"
                        "请清理旧占位图或传 --covers-dir 整套同步"
                    )
                for canonical, *_ in REQUIRED_COVERS:
                    src = _resolve_cover_file(source_dir, canonical)
                    if src is not None:
                        target = dest / canonical
                        if src.resolve() != target.resolve():
                            assembly.copy(src, target)

    if source_dir is not None:
        manifest = source_dir / "covers-manifest.txt"
        if manifest.is_file():
            target_manifest = dest / "covers-manifest.txt"
            if manifest.resolve() != target_manifest.resolve():
                assembly.copy(manifest, target_manifest)

    missing = [canonical for canonical, *_ in REQUIRED_COVERS if not (dest / canonical).is_file()]
    require(not missing,
            f"完整交付目录缺少四比例封面：{', '.join(missing)}"
            "（必须齐备 cover-16x9/4x3/3x4/9x16，请传 --covers-dir 指定正式封面目录整套同步，严禁只放 16x9 或自制假占位图）")

    verified = {}
    for canonical, ratio, min_w, min_h, exact_size in REQUIRED_COVERS:
        w, h = _check_cover_image(dest / canonical, ratio, min_w, min_h, exact_size)
        verified[canonical] = f"{w}x{h}"

    yt_dst = dest / "YouTube-繁中" / "封面-YouTube.jpg"
    yt_src = None
    if source_dir is not None:
        for name in ("封面-YouTube.jpg", "封面-YouTube.png"):
            cand = source_dir / name
            if cand.is_file():
                yt_src = cand
                break
    if yt_src is None and yt_dst.is_file():
        yt_src = yt_dst
    if yt_src is None:
        yt_src = dest / "cover-16x9.png"
    _ensure_youtube_jpeg(yt_src, yt_dst)
    verified["YouTube-繁中/封面-YouTube.jpg"] = f"{yt_dst.stat().st_size}B"
    return verified


def _read_optional_text(folder, *names):
    for name in names:
        p = folder / name
        if p.is_file():
            text = p.read_text(encoding="utf-8-sig").strip()
            if text:
                return text
    return ""


def _to_traditional_copy(text):
    if not text:
        return ""
    try:
        import opencc
        return opencc.OpenCC("s2tw").convert(text).replace("臺", "台")
    except Exception:
        return text


def write_publish_manifest(day, revision, frozen, dest):
    """Item 629: 导出结束自动生成标准 publish.json，打通工作台四平台一键发布。"""
    dest.mkdir(parents=True, exist_ok=True)
    bili_title = _read_optional_text(frozen, "标题-B站.txt", "标题.txt")
    if not bili_title:
        cover_txt = _read_optional_text(frozen, "封面文字.txt")
        bili_title = cover_txt.splitlines()[0].strip() if cover_txt else f"羊毛团日报 {day}"
    bili_desc = _read_optional_text(frozen, "简介-B站.txt", "简介.txt")
    bili_pinned = _read_optional_text(dest, "B站置顶评论-章节导读.txt")
    ch_short = _read_optional_text(frozen, "短标题-视频号.txt")
    if not ch_short:
        ch_short = re.split(r"[：:｜|，,]", bili_title)[0].strip()[:16]
    ch_body = _read_optional_text(frozen, "简介-视频号.txt") or bili_desc
    x_text = _read_optional_text(frozen, "x-video-post.txt", "随帖-X.txt", "x-daily-text-only.txt")
    yt_dir = dest / "YouTube-繁中"
    yt_title = _read_optional_text(yt_dir, "標題.txt", "標題-zh-hant.txt") or _read_optional_text(frozen, "標題-YouTube.txt", "標題.txt") or _to_traditional_copy(bili_title)
    yt_desc = _read_optional_text(yt_dir, "簡介.txt", "簡介-zh-hant.txt") or _read_optional_text(frozen, "簡介-YouTube.txt", "簡介.txt") or _to_traditional_copy(bili_desc)

    cn_mp4 = f"{day}-yangmao-zh-CN.mp4"
    x_mp4 = f"{day}-yangmao-X.mp4"
    yt_mp4 = f"YouTube-繁中/{day}-yangmao-zh-Hant.mp4"
    yt_srt = f"YouTube-繁中/{day}-yangmao-zh-Hant.srt"
    covers = {}
    for key, rel in (
        ("16x9", "cover-16x9.png"),
        ("4x3", "cover-4x3.png"),
        ("3x4", "cover-3x4.png"),
        ("9x16", "cover-9x16.png"),
        ("bili-16x9", "cover-16x9.png"),
        ("youtube", "YouTube-繁中/封面-YouTube.jpg"),
    ):
        if (dest / rel).is_file():
            covers[key] = rel

    manifest = {
        "version": 1,
        "day": day,
        "revision": revision,
        "name": f"羊毛团日报 {day} ({revision})",
        "video": cn_mp4,
        "covers": covers,
        "platforms": {
            "bilibili": {
                "title": bili_title,
                "desc": bili_desc,
                "tags": ["羊毛团日报", "AI", "人工智能"],
                "category": "人工智能",
                "topics": [],
                "copyright": "original",
                "creation_statement": "none",
                "collection": "",
                "pinned_comment": bili_pinned,
                "covers": [k for k in ("4x3", "bili-16x9") if k in covers],
            },
            "channels": {
                "shortTitle": ch_short,
                "body": ch_body,
                "topics": ["AI", "羊毛团日报"],
                "original": True,
                "collection": "",
                "covers": [k for k in ("3x4", "4x3") if k in covers],
            },
            "youtube": {
                "title": yt_title,
                "desc": yt_desc,
                "tags": ["AI", "羊毛團日報"],
                "video": yt_mp4,
                "subtitle": yt_srt if (dest / yt_srt).is_file() else "",
                "covers": ["youtube"] if "youtube" in covers else (["16x9"] if "16x9" in covers else []),
                "made_for_kids": False,
                "visibility": "public",
                "playlist": "",
            },
            "x": {
                "video": x_mp4 if (dest / x_mp4).is_file() else cn_mp4,
                "text": x_text,
            },
        },
    }
    out_path = dest / "publish.json"
    assembly.write(out_path, manifest)
    return out_path


def preflight(day, revision):
    """上游供稿门禁（写手/签发前一键预检）：提前拦截缺文件、简繁屏显错位、素材零令牌或断链路径。"""
    root = assembly.R/"video/episodes"/day
    frozen = root/"revisions"/revision
    problems = []
    for name in ("script.txt", "screen-captions.txt", "screen-captions-zh-hant.txt", "画面素材清单.md"):
        p = frozen/name
        if not p.is_file() or not p.read_text(encoding="utf-8-sig").strip():
            problems.append(f"缺少或为空：{p}")
    rows = []
    if not problems:
        try:
            rows = signed_rows(frozen)
            for idx, ((ck, _), (tk, _)) in enumerate(rows, 1):
                if normalize_signed_key(tk) != ck:
                    problems.append(f"屏显第 {idx} 行简繁键错位：简体 {ck} vs 繁体 {tk}")
        except Exception as exc:
            problems.append(f"屏显解析失败：{exc}")
    sources = {}
    if (frozen/"画面素材清单.md").is_file():
        try:
            sources = inventory(frozen)
            if not sources:
                problems.append("画面素材清单未解析出任何机器令牌路径（请在清单内附反引号路径或同目录放 画面素材清单-机器令牌增补.md）")
        except Exception as exc:
            problems.append(f"素材清单校验失败：{exc}")
    mainline_keys = sorted({ck for (ck, _), _ in rows if ck.startswith("主线")})
    missing_main = [k for k in mainline_keys if not sources.get(k)]
    if missing_main:
        problems.append(f"以下主线条目缺少可解析素材路径：{missing_main}")
    report = {
        "day": day,
        "revision": revision,
        "ok": not problems,
        "caption_rows": len(rows),
        "manifest_keys": sorted(sources.keys()),
        "media_files": sum(len(v) for v in sources.values()),
        "supplement_used": (frozen/"画面素材清单-机器令牌增补.md").is_file(),
        "problems": problems,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    require(not problems, "上游供稿 preflight 未通过：\n  - " + "\n  - ".join(problems))
    return report


def prepare_episode(day, revision):
    """Deterministically generate or refresh voice-zh-CN/episode.json from signed script.txt."""
    root = assembly.R/"video/episodes"/day
    frozen = root/"revisions"/revision
    script_path = frozen/"script.txt"
    require(script_path.is_file(), f"缺少签发口播稿：{script_path}")
    narration = script_path.read_text(encoding="utf-8-sig").replace("\r\n", "\n").strip()
    require(chars(narration), f"签发口播稿为空：{script_path}")
    approved_sha = digest(script_path)
    paragraphs = [p.strip() for p in re.split(r"\n\s*\n", narration) if p.strip()]
    require(len(paragraphs) >= 3, "口播稿段落数不足，无法识别固定开场与正文结构")
    fixed_opening = [ln.strip() for ln in paragraphs[0].splitlines() if ln.strip()]
    captions, caption_display = build_captions(narration)

    voice = root/"production"/revision/"voice-zh-CN"
    voice.mkdir(parents=True, exist_ok=True)
    ep_path = voice/"episode.json"
    existing = assembly.read(ep_path) if ep_path.is_file() else {}
    episode = {
        "schema_version": 1,
        "mode": "daily",
        "edition_date": day,
        "source_revision": revision,
        "approved_sha256": approved_sha,
        "status": "pending_review",
        "timezone": "Asia/Shanghai",
        "locale": "zh-CN",
        "fixed_opening": fixed_opening,
        "narration": narration,
        "paragraphs": paragraphs,
        "captions": captions,
        "caption_display": caption_display,
        "closing_sections": ["tools", "community"],
        "isolate_fixed_signoff": True,
    }
    for keep_key in ("entries", "summary_para", "voice_direction", "voice_pronunciations", "edition_context"):
        if keep_key in existing:
            episode[keep_key] = existing[keep_key]
    caption_texts(episode)
    assembly.write(ep_path, episode)
    report = {
        "episode": str(ep_path),
        "approved_sha256": approved_sha,
        "paragraphs": len(paragraphs),
        "captions": len(captions),
        "max_caption_chars": max(len(chars(c)) for c in captions),
        "max_display_len": max(len(d) for d in caption_display),
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return ep_path


def run(args):
    check_tools()
    if args.stage == "sample-shots":
        require(args.project, "sample-shots 需要 --project <已装配工程目录>")
        require(args.output, "sample-shots 需要 --output <拼图输出目录>")
        sample_shots(args.project, args.output, workers=args.workers, guide=args.guide)
        return
    require(args.date, "需要 --date YYYY-MM-DD")
    require(args.revision, "需要 --revision daily-vN")
    day = date.fromisoformat(args.date).isoformat()
    require(re.fullmatch(r"daily-v[1-9]\d*",args.revision), "版本格式：daily-v1 / daily-v2")
    if args.stage == "preflight":
        preflight(day, args.revision)
        return
    if args.stage == "prepare-episode":
        prepare_episode(day, args.revision)
        return
    require(args.approved and args.cut and re.fullmatch(r"cut\d+",args.cut),
            "版本格式：daily-v2 / cut01，并需提供 --approved 签发指纹")
    root = assembly.R/"video/episodes"/day
    frozen = root/"revisions"/args.revision
    voice = root/"production"/args.revision/"voice-zh-CN"
    base = Path("G:/Yangmao-Media/video")/(day+"-daily")/args.revision
    work = base/"fixed"/args.cut
    out = work/args.revision
    plan = assembly.read(voice/"episode.json")
    require(len(args.approved)>=12 and digest(frozen/"script.txt").startswith(args.approved.lower())
            and plan["approved_sha256"] == digest(frozen/"script.txt"), "签发版本不一致")
    projects = [out/f"openmotion-zh-{lang}-review-{args.cut}" for lang in ("CN","Hant")]
    design = out/"pictures.json"
    if args.stage in ("plan","build"):
        require(plan.get("closing_sections")==["tools","community"], "配音计划未标记工具和社区两段")
        caption_texts(plan)
        if args.stage=="plan":
            out.mkdir(parents=True,exist_ok=False)
        else:
            require(design.is_file() and not any(p.exists() or p.is_symlink() for p in projects),
                    "请先生成画面表；已有工程请使用新 cut")
        opts = argparse.Namespace(date=day, revision=args.revision, voice_root=voice, approved=args.approved,
                                  workdir=work, joined_intro=True, suffix=args.cut, budget_only=True)
        assembly.build(opts)
        budget = assembly.read(out/"packaging-budget.json")
        shots = layout(plan,assembly.read(voice/"timings.json"),budget)
        rows, sources = signed_rows(frozen), inventory(frozen)
        identity = hashlib.sha256(json.dumps([budget,rows,sources,plan],sort_keys=True).encode()).hexdigest()
        if args.stage=="plan":
            media_info = {}
            for key, paths in sources.items():
                for path in paths:
                    entry = {"path": path, "kind": "video" if Path(path).suffix.lower() in (".mp4", ".webm", ".mov", ".m4v") else "image"}
                    try:
                        if entry["kind"] == "image":
                            from PIL import Image
                            with Image.open(path) as im:
                                entry["width"], entry["height"] = im.size
                        else:
                            info = json.loads(subprocess.check_output([
                                "ffprobe", "-v", "error", "-show_entries",
                                "stream=codec_type,width,height:format=duration", "-of", "json", str(path)]))
                            vstream = next((x for x in info.get("streams", []) if x.get("codec_type") == "video"), {})
                            entry["width"] = vstream.get("width")
                            entry["height"] = vstream.get("height")
                            entry["duration"] = float(info.get("format", {}).get("duration", 0) or 0)
                    except Exception as exc:
                        entry["probe_error"] = str(exc)[:120]
                    media_info.setdefault(key, []).append(entry)
            assembly.write(out/"guide.json",dict(shots=shots,rows=rows,sources=sources,media=media_info))
            assembly.write(design,dict(clock=identity, pictures={
                s["id"]:({"crop":[.5,.5,1]} if s.get("media") else {"line":None,"focus":"","hant":""})
                for s in shots if not s.get("section")}))
            print(design)
            return
        data = assembly.read(design)
        require(set(data)=={"clock","pictures"} and data["clock"]==identity, "画面表与当前签发时钟不一致")
        compose(shots,data["pictures"],rows,sources)
        assembly.check_editorial_schedule(shots,budget["editorial_spans"],30)
        entries = plan.get("entries")
        display = plan["caption_display"]
        if not entries:
            # Earlier episodes stored approved summary and display lines separately.
            presentation = assembly.read(out/"presentation.json")
            require(set(presentation)=={"entries","caption_display","approved_sha256"}
                    and presentation["approved_sha256"]==plan["approved_sha256"], "摘要或字幕版本不符")
            entries, display = presentation["entries"], presentation["caption_display"]
        validate_captions(plan["captions"], display, plan.get("narration"))
        configured_summary = plan.get("summary_para")
        cue_paras = [e.get("cue", {}).get("para") for e in entries if isinstance(e, dict)]
        summary_para = configured_summary if isinstance(configured_summary, int) else (
            cue_paras[0] if cue_paras and all(p == cue_paras[0] for p in cue_paras) else 1)
        require(all(set(e)=={"title","tab","label","detail","cue"} and set(e["cue"])=={"para","needle"}
                    and e["cue"]["para"]==summary_para and chars(e["cue"]["needle"]) and
                    chars(e["cue"]["needle"]) in chars(plan["paragraphs"][summary_para])
                    for e in entries), "摘要必须引用本期摘要口播")
        positions = [chars(plan["paragraphs"][summary_para]).index(chars(e["cue"]["needle"])) for e in entries]
        require(positions == sorted(set(positions)), "摘要锚点重复或倒序")
        opts.fixed_board = dict(entries=entries,shots=shots)
        opts.display_lines = display
        opts.budget_only = False
        project,_ = assembly.build(opts)
        assembly.clone_hant(project,opts.fixed_board)
        assembly.write(out/"board.json",opts.fixed_board)
        for p in projects:
            gate("storyboard",p)
            gate("check",p)
        assembly.write(out/"inputs.json",dict(files=inputs(design,voice,frozen),
                       projects=[fingerprint(p) for p in projects]))
        print(out)
        return
    require(args.review and args.review.strip(),"请提供实际分镜或手机审片记录")
    state = assembly.read(out/"inputs.json")
    require(state["files"]==inputs(design,voice,frozen),
            "输入已变化，请另起 cut")
    for p in projects:
        require(verify(p)==0, "工程输入已变化")
    dest = out/"delivery"
    renderer = ["--renderer",HERE/"render-edition.mjs","--workers","2"]
    videos = [dest/f"{day}-yangmao-zh-CN.mp4", dest/"YouTube-繁中"/f"{day}-yangmao-zh-Hant.mp4",
              dest/f"{day}-yangmao-X.mp4"]
    editions = getattr(args, "editions", "auto") or "auto"
    covers_dir = getattr(args, "covers_dir", None)
    cover = dest/"cover-16x9.png"
    pending_x = dest/"x-edition-pending.json"
    if args.stage=="export":
        require(assembly.read(out/"preview-inputs.json")==[fingerprint(p) for p in projects],
                "预览后工程已变化")
        for lang,p in zip(("CN","Hant"),projects):
            require(completed(out/f"phone-{lang}.mp4",fingerprint(p),"preview"),
                    f"{lang}: 缺少手机预览")
        want_x = editions in ("all", "x") or (editions == "auto" and (bool(covers_dir) or cover.is_file()))
        if want_x:
            sync_and_verify_cover_set(day, frozen, dest, covers_dir=covers_dir)
        if editions == "x":
            require(completed(videos[0], fingerprint(projects[0]), "video"),
                    "补出 X 版前必须先完成简体标准版导出")
            x_key = hashlib.sha256((digest(videos[0])+digest(cover)).encode()).hexdigest()
            if not completed(videos[2], x_key, "video"):
                gate("x", projects[0], "--standard", videos[0], "--cover", cover, "--video", videos[2])
                assembly.write(videos[2].with_suffix(".openmotion.json"),
                               dict(project_sha256=x_key, video_sha256=digest(videos[2])))
            log = subprocess.check_output([sys.executable,"-X","utf8",SCANNER,videos[2]], text=True)
            (out/"flash-X.log").write_text(log, encoding="utf8")
            require(f"frames: {probe_video(videos[2])['nb_frames']}\n" in log and "FLASH-SCAN PASS" in log,
                    "X: 闪帧扫描未覆盖全部帧")
            if pending_x.exists():
                pending_x.unlink()
            write_publish_manifest(day, args.revision, frozen, dest)
            print(dest)
            return
    for lang,p,v,expected in zip(("CN","Hant"),projects,videos,state["projects"]):
        phone = out/f"phone-{lang}.mp4"
        if args.stage=="preview":
            stamp = out/f"approved-{lang}.json"
            if not stamp.exists():
                require(fingerprint(p)==expected, "装配后工程已变化")
                gate("approve-storyboard",p,"--approval-reference",args.review)
                assembly.write(stamp,fingerprint(p))
            approved = assembly.read(stamp)
            require(fingerprint(p)==approved, "分镜审阅后工程已变化")
            if not completed(phone,approved,"preview"):
                gate("preview",p,"--video",phone,*renderer)
        else:
            gate("approve",p,"--preview",phone,"--approval-reference",args.review)
            if not completed(v,fingerprint(p),"video"):
                gate("export",p,"--video",v,*renderer)
            captions = v.with_suffix(".srt")
            if captions.exists():
                require(digest(captions)==digest(p/"captions.srt"), "已有字幕内容不同")
            else:
                assembly.copy(p/"captions.srt",captions)
    if args.stage=="preview":
        assembly.write(out/"preview-inputs.json",[fingerprint(p) for p in projects])
    else:
        scan_targets = [("CN", videos[0]), ("Hant", videos[1])]
        if want_x:
            x_key = hashlib.sha256((digest(videos[0])+digest(cover)).encode()).hexdigest()
            if not completed(videos[2],x_key,"video"):
                gate("x",projects[0],"--standard",videos[0],"--cover",cover,"--video",videos[2])
                assembly.write(videos[2].with_suffix(".openmotion.json"),
                               dict(project_sha256=x_key,video_sha256=digest(videos[2])))
            if pending_x.exists():
                pending_x.unlink()
            scan_targets.append(("X", videos[2]))
        else:
            assembly.write(pending_x, {
                "status": "deferred_waiting_official_cover",
                "required_cover": str(cover),
                "required_covers": [name for name, *_ in REQUIRED_COVERS] + ["YouTube-繁中/封面-YouTube.jpg"],
                "cn_ready": str(videos[0]),
                "hant_ready": str(videos[1]),
                "next_command": f"python -X utf8 {Path(__file__).name} export --date {day} --revision {args.revision} --approved {args.approved} --cut {args.cut} --editions x --covers-dir {ASSETS_ROOT / day / 'covers'} --review <approval>",
            })
            print("NOTICE: 简体与繁体成片已完成；因正式四比例封面未就绪，X 版已安全延后（严禁画假占位图），正式封面放行后执行 --editions x --covers-dir <封面目录> 即可整套同步并秒补 X 版。", flush=True)
        for lang,v in scan_targets:
            log = subprocess.check_output([sys.executable,"-X","utf8",SCANNER,v],text=True)
            (out/f"flash-{lang}.log").write_text(log,encoding="utf8")
            require(f"frames: {probe_video(v)['nb_frames']}\n" in log and "FLASH-SCAN PASS" in log,
                    f"{lang}: 闪帧扫描未覆盖全部帧")
        write_publish_manifest(day, args.revision, frozen, dest)
        print(dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage",choices=["preflight","prepare-episode","plan","build","preview","export","sample-shots"])
    parser.add_argument("--date")
    parser.add_argument("--revision")
    parser.add_argument("--approved")
    parser.add_argument("--cut")
    parser.add_argument("--editions",choices=["auto","all","cn,hant","x"],default="auto")
    parser.add_argument("--covers-dir")
    parser.add_argument("--review")
    parser.add_argument("--project")
    parser.add_argument("--guide")
    parser.add_argument("--output")
    parser.add_argument("--workers",type=int,default=2)
    run(parser.parse_args())
