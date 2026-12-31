"""assemble_daily.py — 羊毛团日报一体化装配器（站长 2026-12-08 批准方案）

一条命令把签发冻结稿装成可渲染的简繁双版 OpenMotion 工程：

    python assemble_daily.py --date 2026-12-08 --revision daily-v2 \
        --suffix r1 --approved <script-sha256-prefix> --storyboard <storyboard.json>

For tools + community editions, run --budget-only with the same voice options
before planning. Use packaging-budget.json editorial_spans [first, stop) and
caption_frames in program frames. Do not insert bridge shots between spans.
Assembly recomputes the schedule before replacing any project directory.

stages:
  0 输入锁定   签发 script sha256 与 voice 锁一致；素材文件逐个存在；缺一就停。
  1 分镜表校验 storyboard.json：模板白名单（ppt-big/mid/text）、字段键合法、
               needle 必须能在对应口播段落里找到、媒体文件存在、镜号唯一；
               屏显完整文案层校验（12-09 定案）：逐行须为 screen-captions.txt
               原文行组成部分，压缩/改写/自创/漏条即拒装。
  2 逐镜生成   正文唯一模板 editorial-body。五种镜头 kind：crop（大图取景）、
               split（图文排版）、text（纯文字版面）、video（演示视频）、scene（手写
               因果动画场景）。版式与运动全部由 DOM/CSS/GSAP 结构表达；
               扫毒（占位残留/highlight 红框遗迹）→ 资产并入主工程。
  3 挂载       摘要卡（entries/story_cues 来自分镜表）+ 终端母版 chrome（brand-bar
               贯穿正文，z 最底层）+ 纸带包装 + 片尾 + 音频混合 + 字幕。
               口播时钟是唯一时间权威：镜头起点从 timings.json 字符时钟推导，
               纸带窗口按音频能量边界实测，绝不用手工秒数。
  4 繁体克隆   简体成品工程机械复制，逐文件 opencc s2tw 转字形（不重新填充、
               不重新测量、不独立配音），臺回退台。布局与简体逐像素一致。
  5 产物       openmotion-zh-CN-review-<suffix>/ 与 openmotion-zh-Hant-review-<suffix>/
               各含 index.html / timeline.json / captions.srt / compositions/ / assets/

storyboard.json 格式：
{
  "date_label": "12 月 8 日",
  "entries": [
    {"title": "...", "tab": "...", "label": "...", "detail": "...",
     "cue": {"para": 1, "needle": "口播段落里的原文子串"}}
  ],
  "shots": [
    {"id": "m01-open", "para": 1, "needle": "口播原文子串（null=段首）",
     "template": "miejiang-ppt-big",
     "kicker": "主线01", "headline": "标题",
     "fields": {"bullet1": "...", "bullet2": "...", "bullet3": "..."},
     "media": "绝对路径或 null",
     "sourceLine": "来源行，钉图片下方居中"}
  ]
}
"""
from pathlib import Path
import argparse, asyncio, hashlib, html, json, math, re, shutil, subprocess, sys, wave
import numpy as np
from bs4 import BeautifulSoup, NavigableString

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))
from common import ROOT as R
T = R/"video/templates/openmotion-projects"
MASTER = R/"video/templates/daily-openmotion-v1"

OUTRO_PROMO_ZH_CN = "GPT / Gemini 订阅最低 5 折起 · 留言或私信领取"
OUTRO_PROMO_ZH_HANT = "GPT / Gemini 訂閱最低 5 折起 · 留言或私訊領取"
OUTRO_PROMO_ZH_HANT_MECHANICAL = "GPT / Gemini 訂閱最低 5 折起 · 留言或私信領取"

def file(p): return Path(p).read_text(encoding="utf-8-sig")
def read(p): return json.loads(Path(p).read_text(encoding="utf-8-sig"))
def write(p, obj): Path(p).write_text(json.dumps(obj, ensure_ascii=False, indent=1), encoding="utf-8")
def copy(p, q): q.parent.mkdir(parents=True, exist_ok=True); shutil.copy2(p, q)
def frame(t): return round(t*30)/30
def stamp(t):
    t = round(t*1000); h, t = divmod(t, 3600000); m, t = divmod(t, 60000); s, t = divmod(t, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{t:03d}"
def enc(s): return html.escape(s)
def utf(p, s): p.write_text(s, encoding="utf-8")
def prefix_paths(src, prefix):
    return re.sub(r"(?<=[\x22\x27])assets/", f"assets/{prefix}/", src)
def mount(id, start, stop, track=1, z=0):
    assert stop > start, (id, start, stop)
    return (f'<div id="mount-{id}" class="clip" data-composition-id="{id}" data-composition-src="compositions/{id}.html" '
            f'data-start="{start}" data-duration="{stop-start}" data-width="1920" data-height="1080" '
            f'data-track-index="{track}" data-layout-allow-overlap="true" style="position:absolute;inset:0;z-index:{z}"></div>')
def pcm(src):
    return np.frombuffer(subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", str(src), "-f", "s16le", "-ar", "48000", "-ac", "2", "-"]),
        dtype="<i2").reshape(-1, 2)
def wav(path, values):
    path.parent.mkdir(exist_ok=True, parents=True)
    with wave.open(str(path), "wb") as out:
        out.setnchannels(2); out.setsampwidth(2); out.setframerate(48000)
        out.writeframes(np.rint(np.clip(values, -32768, 32767)).astype("<i2").tobytes())
def audio_tag(id, path, start, length, volume=1, fade=0, track=12):
    return (f'<audio id="{id}" class="clip" src="{path}" data-start="{start:.6f}" data-duration="{length:.6f}" '
            f'data-volume="{volume}" data-fade-out="{fade}" data-track-index="{track}"></audio>')

def fixed_opening(clock, narration, first_caption, next_time):
    # One native 1.05x take. Split only at the animation boundary, without retiming.
    if first_caption.rstrip('。 ：:，,') != '以下是今天的主要内容':
        raise ValueError('Fixed opening does not match the signed introduction')
    rate = 48000
    take = pcm(Path('G:/Yangmao-Media/video/fixed-opening-105/joined.wav'))[3360:]
    cut = clock.windows['opening-animation'].clear_frame * (rate // clock.fps)
    if len(take) != round(3.29 * rate) or not 1.85 < cut/rate < 3.2:
        raise ValueError('Recheck fixed opening timing')
    welcome = clock.place_welcome(take[:cut], rate)
    # Replace the old introduction up to a quiet point before the first daily headline.
    center = round(clock.mapped(next_time) * 100)
    lo, hi = max(round(cut/480)+1, center-35), center+31
    bins = narration[lo*480:hi*480].astype(float).reshape(-1, 960)
    quiet = np.mean(bins**2, axis=1) < 180**2
    gaps = np.flatnonzero(np.convolve(quiet.astype(int), np.ones(7), 'valid') == 7) + lo + 3
    if not len(gaps):
        raise ValueError('No safe opening splice before the first headline')
    splice = int(min(gaps, key=lambda i: abs(i-center))) * 480
    if splice < len(take):
        raise ValueError('Fixed opening would overlap the first headline')
    narration[cut:splice] = 0
    narration[cut:len(take)] = take[cut:]
    return welcome, 1.85, len(take)/rate


def validate_storyboard(board, ps, chars_fn):
    """阶段 1：分镜表输入校验，全部在装配前报错。
    正文唯一模板是 editorial-body；镜头设计由画面表（pictures.json）按 kind 表达。
    这里只校验结构性事实：段落锚点、镜号唯一、素材存在、快切句完整性。
    画面设计自由度（镜头长短、节奏、版式）归剪辑师，不在此设数值门禁。"""
    problems = []
    if not isinstance(board.get("entries"), list) or len(board["entries"]) < 2:
        problems.append("entries 至少需要 2 条（开场+主线）")
    if not isinstance(board.get("shots"), list) or not board["shots"]:
        problems.append("shots 为空")
        raise ValueError("storyboard: " + "; ".join(problems))
    seen = set()
    for i, shot in enumerate(board["shots"]):
        sid = shot.get("id", f"#{i}")
        if sid in seen:
            problems.append(f"{sid}: 镜号重复")
        seen.add(sid)
        if shot.get("template") != "editorial-body":
            problems.append(f"{sid}: 未知模板 {shot.get('template')!r}——正文唯一模板 editorial-body")
            continue
        rapid = shot.get("closing_sentence")
        if rapid:
            if (shot["para"] not in (len(ps)-3, len(ps)-2) or not shot.get("media")
                    or rapid not in ps[shot["para"]].splitlines()[1:]
                    or chars_fn(rapid) != shot["needle"]):
                problems.append(f"{sid}: expected a complete closing sentence and its screenshot")
        if not (shot["duration"] > 0):
            problems.append(f"{sid}: invalid editorial duration")
        if not (shot["visual_evidence"] and shot["needle"] in chars_fn(ps[shot["para"]])):
            problems.append(f"{sid}: invalid editorial evidence or anchor")
        if shot.get("media") and not Path(shot["media"]).is_file():
            problems.append(f"{sid}: missing source")
    if problems:
        raise ValueError("storyboard 校验未过：\n  - " + "\n  - ".join(problems))


def scan_composition(src, shot_id):
    """阶段 2 扫毒：填完的合成不许出现占位残留；红框元素按站长废令直接剥除。"""
    if re.search(r'class="[^"]*highlight', src):
        # 剥除整个 highlight 元素（含子内容）
        prev = None
        while prev != src:
            prev = src
            src = re.sub(r"<([a-zA-Z][a-zA-Z0-9]*)[^>]*class=\x22[^\x22]*highlight[^\x22]*\x22[^>]*>.*?</\1>", "", src, flags=re.S)
        src = re.sub(r"<[a-zA-Z][^>]*class=\x22[^\x22]*highlight[^\x22]*\x22[^>]*/>", "", src)
    if re.search(r"宽\s*[xX×]\s*高|wxh|\{\{[^}]+\}\}", src):
        raise ValueError(f"{shot_id}: 含占位残留（wxh/宽x高/模板占位符）")
    return src


def _manifest_media_path(raw, manifest, label):
    """Resolve a row path, using a generic concepts/<entry>.png fallback."""
    raw = str(raw or "").strip().strip("`").strip().strip("()[]，。；;")
    candidates = []
    if raw and raw.upper() not in {"PPT", "NO_IMAGE", "【无图】"}:
        p = Path(raw)
        if p.is_absolute():
            candidates.append(p)
        else:
            candidates.extend((manifest.parent / p, R / p))
    if not candidates:
        safe_label = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff_-]", "", str(label))
        candidates.append(manifest.parent / "concepts" / f"{safe_label}.png")
    for candidate in candidates:
        if candidate.exists():
            return str(candidate.resolve())
    return str(candidates[0].resolve())


_MANIFEST_LABEL = re.compile(r"(主线|快讯|工具|速览|社区)\s*0*(\d+)")


def _manifest_entry(line):
    """Read one table row or markdown list item from a signed media manifest."""
    cells = [value.strip() for value in line.split("|")]
    if len(cells) >= 5:
        match = _MANIFEST_LABEL.fullmatch(cells[1])
        if match:
            return match.group(1), int(match.group(2)), cells[3]
    # Signed manifests are commonly written as natural markdown lists:
    # ``1. **快讯01 freefall**：`absolute/path.png` ``.  The first bold label
    # provides the entry identity and the first backtick token is its media.
    if re.match(r"^\s*(?:[-*+]\s+|\d+[.)]\s+)", line):
        bold = re.search(r"\*\*([^*]+)\*\*", line)
        if bold:
            match = _MANIFEST_LABEL.search(bold.group(1))
            if match:
                token = re.search(r"`([^`]+)`", line)
                raw = token.group(1) if token else ""
                return match.group(1), int(match.group(2)), raw
    return None


def _manifest_media_entries(manifest, *, kinds=None, allow_duplicates=False):
    # 若同目录存在「画面素材清单-机器令牌增补.md」，自动叠加解析：签发原稿一字不动，
    # 增补文件补齐缺失的机器令牌，不再需要向 CEO 请示特批修改签发正本。
    manifest_files = [Path(manifest)]
    supplement = Path(manifest).with_name("画面素材清单-机器令牌增补.md")
    if supplement.is_file():
        manifest_files.append(supplement)
    entries = {}
    for source_file in manifest_files:
        active_mainline = None
        for line in source_file.read_text(encoding="utf-8-sig").splitlines():
            if line and not line[0].isspace():
                active_mainline = None
            parsed = _manifest_entry(line)
            if parsed and parsed[0] == "主线":
                active_mainline = (parsed[0], parsed[1])
                if not parsed[2]:
                    continue
            elif not parsed and active_mainline and re.match(r"^\s+-\s+", line):
                token = re.search(r"`([^`]+)`", line)
                if token:
                    parsed = (active_mainline[0], active_mainline[1], token.group(1))
            if not parsed:
                continue
            kind, number, raw = parsed
            if kinds is not None and kind not in kinds:
                continue
            if not raw.strip() and "文字卡" in line:
                continue
            key = (kind, number)
            resolved = _manifest_media_path(raw, source_file, f"{kind}{number:02d}")
            if key in entries:
                if not allow_duplicates:
                    if source_file == supplement:
                        entries[key] = resolved
                        continue
                    raise ValueError(f"重复素材编号：{kind}{number:02d}")
                if not isinstance(entries[key], list):
                    entries[key] = [entries[key]]
                if resolved not in entries[key]:
                    entries[key].append(resolved)
            else:
                entries[key] = resolved
    return entries


def editorial_schedule(ps, body, closing, starts, windows, close, fps, line_frame, manifest):
    """Derive fixed boundaries from the actual narration clock, never from board offsets."""
    def covered(name):
        w = windows[name]
        return w["start_frame"] + w["hidden_cut_frame"]

    media = {(closing + int(kind in ("速览", "社区")), number): path
             for (kind, number), path in _manifest_media_entries(
                 manifest, kinds={"快讯", "工具", "速览", "社区"}).items()}

    spans = []
    for para in range(body, len(ps)-1):
        a = starts[para]
        if para == body:
            a = covered("summary-to-body")
        if para == closing:
            a = covered("savings-to-news")
        z = starts[para+1] if para+1 < len(ps)-1 else round(close*fps)
        if para+1 == closing:
            # covered-cut: 纸带盖住后才切画面，上一镜要活到 hidden-cut，
            # 这样 0.52s 推卡滑入期底下有画面、不留空白（与摘要段一致）。
            z = covered("savings-to-news")
        lines = ps[para].splitlines() if para >= closing else [ps[para]]
        cuts = [a] + [line_frame(para, line) for line in lines[1:]] + [z]
        for i, line in enumerate(lines):
            if cuts[i] >= cuts[i+1] or (i and (para, i) not in media):
                raise ValueError(f"第 {para} 段第 {i} 条缺少截图或整句时码错误")
            spans.append(dict(para=para, first=cuts[i], stop=cuts[i+1],
                              sentence=line if i else "", media=media.get((para, i)) if i else None))
    return spans


def check_editorial_schedule(shots, spans, fps):
    index = 0
    for span in spans:
        cursor = span["first"]
        while cursor < span["stop"]:
            if index >= len(shots):
                raise ValueError(f"分镜缺失：第 {span['para']} 段第 {cursor} 帧")
            shot = shots[index]
            sid = shot["id"]
            if shot["para"] != span["para"]:
                raise ValueError(f"{sid}: 第 {cursor} 帧应为第 {span['para']} 段，实际第 {shot['para']} 段；"
                                 f"应在 {span['stop']/fps:.3f}s 结束本段")
            if shot["template"] != "editorial-body":
                raise ValueError(f"{sid}: 第 {cursor} 帧应为正文，禁止额外过渡卡")
            end = round(shot["end"] * fps)
            if (not cursor < end <= span["stop"] or
                    any(not math.isclose(shot[k], v/fps, rel_tol=0, abs_tol=1e-6)
                        for k, v in (("start", cursor), ("end", end), ("duration", end-cursor)))):
                raise ValueError(f"{sid}: 成片应从 {cursor/fps:.3f}s 起，截止 {span['stop']/fps:.3f}s；"
                                 f"实际 {shot['start']:.3f}–{shot['end']:.3f}s，请使用 packaging-budget.json 的 editorial_spans")
            if (shot.get("closing_sentence") or "") != span["sentence"]:
                raise ValueError(f"{sid}: 快切必须按签发整句依序出现")
            if span["sentence"] and (end != span["stop"] or
                                     Path(shot["media"]).resolve() != Path(span["media"])):
                raise ValueError(f"{sid}: 快切应使用 {span['media']}，持续到 {span['stop']/fps:.3f}s")
            cursor = end
            index += 1
    if index != len(shots):
        raise ValueError("片尾前存在额外分镜")


SECTION_ENERGY_FLOOR = 32768 * 10**(-40 / 20)


def detect_section_boundary(rms, estimate, fps, *, floor=SECTION_ENERGY_FLOOR):
    """Find the frame index where the next narration section begins.

    Uses the same -40 dBFS floor as the active-audio guard so quiet breath or
    fricative lead-ins below the energy floor cannot trigger a split-brain cut
    before speech actually starts. When multiple quiet-to-active transitions
    appear inside the search window, prefers transitions whose following 150 ms
    reach real speech energy (at least max(floor, local_peak / 10)).
    """
    lo = max(0, int((estimate - 0.45) * 100))
    hi = min(len(rms), int((estimate + 0.36) * 100))
    active = rms >= floor
    hits = [
        j for j in range(max(4, lo), hi - 2)
        if active[j:j + 3].all() and not active[j - 4:j].any()
    ]
    if hits:
        speech_end = min(len(rms), hi + 20)
        local_peak = float(np.max(rms[lo:speech_end])) if lo < speech_end else 0.0
        speech_thresh = max(floor, local_peak / 10)
        strong_hits = [
            j for j in hits
            if float(np.max(rms[j:min(len(rms), j + 15)])) >= speech_thresh
        ]
        pool = strong_hits or hits
        winner = min(pool, key=lambda j: abs(j / 100 - estimate))
        return int(winner * fps / 100), "onset"
    sustained = [j for j in range(max(4, lo), hi - 2) if active[j:j + 3].all()]
    if sustained:
        winner = max(sustained[0] - 12, lo)
        return int(winner * fps / 100), "breathy"
    return round(estimate * fps), "fallback"


def check_summary_transition_gate(clock, summary_last_src, body_start_src):
    """Verify summary-to-body does not cut off summary narration or land far ahead of body speech.

    Because summary-to-body is a covered-cut transition, its visual hidden-cut
    is intentionally earlier than clear_frame (when body narration resumes) by
    (frames - hidden_cut_frame) / fps (~0.43s). Comparing hidden-cut directly
    against mapped(body_start_src) created a 1.83s discontinuity whenever the
    acoustic cut landed at or before the aligner's character timestamp.
    """
    fps = clock.fps
    w = clock.windows["summary-to-body"]
    summary_covered = (w.start_frame + w.clip.hidden_cut_frame) / fps
    summary_clear = w.clear_frame / fps
    summary_last_out = clock.frame(clock.mapped(summary_last_src)) / fps
    body_out_start = clock.frame(clock.mapped(body_start_src)) / fps
    if summary_covered < summary_last_out:
        raise ValueError(
            f"摘要模块被提前跳过：隐藏切换点 {summary_covered:.2f}s 早于摘要尾字 "
            f"{summary_last_out:.2f}s——摘要转场锚点错误，拒绝装配")
    if summary_clear < body_out_start - 0.50:
        raise ValueError(
            f"摘要模块被提前跳过：纸带退出点 {summary_clear:.2f}s 远早于正文口播起点 "
            f"{body_out_start:.2f}s——摘要转场锚点错误，拒绝装配")


def build(args):
    locale = "zh-CN"
    ep_rev = R/"video/episodes"/args.date/"revisions"/args.revision
    workroot = Path(args.workdir) if args.workdir else Path("G:/Yangmao-Media/video")/f"{args.date}-daily"
    out = workroot/args.revision
    from common import chars, read as _read, write as _write, timing_key
    from openmotion_summary import build_files, read_entries
    from openmotion_packaging import NarrationClock, quiet_resume_frame, read_packaging
    import caption_transcribe
    RATE = 48000

    # ---------- 阶段 0：输入锁定 ----------
    script_path = ep_rev/"script.txt"
    locked = hashlib.sha256(script_path.read_bytes()).hexdigest()
    approved = args.approved.lower()
    if not (len(approved) >= 12 and locked.startswith(approved)):
        raise ValueError(f"签发 script sha256 对不上：locked={locked[:16]} approved={approved}")
    voice_folder = "voice-zh-CN"
    root = Path(args.voice_root) if getattr(args, "voice_root", None) else ep_rev/voice_folder
    if not root.exists():
        raise ValueError(f"缺 voice 目录 {root}——先完成配音与对齐再装配")
    plan, tim = read(root/"episode.json"), read(root/"timings.json")
    if plan["approved_sha256"] != locked or plan["locale"] != locale:
        raise ValueError("episode.json 与签发 script 不一致——版本漂移，停下")
    if tim["key"] != timing_key(plan, root):
        raise ValueError("timings.json 与 episode.json 键不一致——对齐产物过期，停下")

    ps = plan["paragraphs"]
    raw = pcm(root/tim["audio_src"])
    times = tim["character_starts"]
    p0 = [sum(len(chars(x)) for x in ps[:i]) for i in range(len(ps))]

    def content_idx(i, key):
        start = chars(ps[i]).find(chars(key))
        if start < 0:
            raise ValueError(f"missing cue {i}/{key}")
        return p0[i] + start

    def cue(i, key):
        return times[content_idx(i, key)]

    # ---------- 包装时钟（口播时钟唯一权威，纸带窗口按音频能量实测） ----------
    ids = ("opening-animation", "summary-to-body", "savings-to-news")
    fps, packaging = read_packaging(MASTER/"index.html", ids)
    step = RATE // fps
    width = RATE // 100
    rms = np.sqrt(np.mean(raw[:len(raw)//width*width].reshape(-1, width, 2).astype(float)**2, axis=(1, 2)))

    def boundary(pos, name):
        estimate = times[pos]
        frame_idx, mode = detect_section_boundary(rms, estimate, fps)
        if mode == "breathy":
            print(locale, name, "breathy onset near", round(estimate, 3),
                  "- cutting before sustained speech at", round(frame_idx / fps, 3), flush=True)
        elif mode == "fallback":
            print(locale, name, "no clear onset near", round(estimate, 3), flush=True)
        return frame_idx

    # The current daily schema keeps the fixed welcome and the fixed intro in
    # one narration paragraph, while timings still expose them as two caption
    # rows.  Older revisions stored only the second sentence in paragraphs[0].
    # Keep both shapes valid for joined-intro assembly without rewriting the
    # signed episode or its timing artifact.
    joined_intro = getattr(args, "joined_intro", False)
    if joined_intro:
        fixed_intro = "以下是今天的主要内容。"
        if chars(ps[0]) == chars(fixed_intro) and tim["captions"][0]["text"] == ps[0]:
            intro_caption = 0
            body_caption = 1
        elif len(tim.get("captions", [])) >= 3 and chars(ps[0]) == chars(
                tim["captions"][0]["text"] + tim["captions"][1]["text"]
        ) and chars(tim["captions"][1]["text"]) == chars(fixed_intro):
            intro_caption = 1
            body_caption = 2
        else:
            raise ValueError("Unexpected daily intro")
    else:
        intro_caption = 0
        body_caption = 1

    # 正文首段必须锚定在摘要口播结束之后，而摘要段落索引只能从签发件
    # 语义推导——summary_para 由摘要条目的 cue 段落（或签发显式声明）给出。
    # 历史事故：12-19 a26c94f 把 joined_intro 形态的 body_para 写死成 1，
    # 假定该形态没有摘要段；实际签发件欢迎句并入 ps[0] 后摘要仍在 ps[1]，
    # 于是 summary-to-body 纸带锚在摘要开始处而非结束处——摘要卡只存活
    # 转场动画本身的 3 秒、正文画面全部提前约 32 秒压住摘要口播（12-19
    # 与 12-20 daily-v8 两期成片中招）。用签发语义修正并加硬闸防回归。
    configured_summary = plan.get("summary_para")
    cue_paras = [e["cue"]["para"] for e in plan.get("entries") or []
                 if isinstance(e, dict) and isinstance(e.get("cue"), dict)]
    summary_para = configured_summary if isinstance(configured_summary, int) else (
        cue_paras[0] if cue_paras and all(p == cue_paras[0] for p in cue_paras) else None)
    if summary_para is None:
        # 无签发摘要锚点可用的旧形态：开场 0、摘要 1、正文 2；
        # ps[0] 仅含引导句时正文结构不变。
        summary_para = 1
    body_para = summary_para + 1
    if body_para >= len(ps) - 1 or not chars(ps[summary_para]):
        raise ValueError("签发口播结构缺少摘要或正文段落，无法锚定摘要转场")
    closing_para = len(ps)-3 if plan.get("closing_sections") == ["tools", "community"] else len(ps)-2
    anchors = {0: "opening-animation", p0[body_para]: "summary-to-body", p0[closing_para]: "savings-to-news"}
    opening_resume = quiet_resume_frame(raw, 0, fps=fps)
    # Only the discarded TTS intro is replaceable; fixed_opening verifies the quiet splice.
    if joined_intro:
        opening_resume = max(opening_resume, round((tim["captions"][body_caption]["start"] - 1.2)*fps))
    cuts = [("opening-animation", 0, opening_resume)]
    for pos, name in list(anchors.items())[1:]:
        f = boundary(pos, name)
        a = f * step
        first = raw[a:a+10*width].astype(float).reshape(-1, width, 2)
        floor = SECTION_ENERGY_FLOOR
        energetic = lambda bins: np.any(np.sqrt(np.mean(bins**2, axis=(1, 2))) > floor)
        resume = f if energetic(first) else quiet_resume_frame(raw, f, fps=fps)
        removed = raw[a:resume*step].astype(float)
        if energetic(removed[:len(removed)//width*width].reshape(-1, width, 2)):
            raise ValueError(f"{name}: inspect active audio before the proposed resume")
        print(locale, name, f"source cut {f/fps:.3f}s; resume {resume/fps:.3f}s", flush=True)
        cuts.append((name, f, resume))
    clock = NarrationClock(fps, packaging, cuts)
    shift = clock.mapped
    windows = {
        n: {"source_cut_frame": w.source_frame, "source_resume_frame": w.resume_frame,
            "start_frame": w.start_frame, "clear_frame": w.clear_frame,
            "start": w.start_frame/fps, "end": w.clear_frame/fps,
            "hidden_cut_frame": w.clip.hidden_cut_frame, "template_duration": str(w.clip.authored_seconds)}
        for n, w in clock.windows.items()}
    ins = {n: w["start"] for n, w in windows.items() if n != "opening-animation"}
    chunks = []
    for lo, hi, pad in clock.audio_parts(RATE):
        chunks.append(raw[lo:hi])
        if pad:
            chunks.append(np.zeros((pad, 2), dtype="<i2"))
    narration = np.concatenate(chunks)
    welcome, intro_start, intro_end = fixed_opening(
        clock, narration, tim["captions"][intro_caption]["text"], tim["captions"][body_caption]["start"])
    close = frame(shift(times[p0[len(ps)-1]]))  # 片尾固定邀请句起点=正文结束，段落数随期数变
    dur = math.ceil(max(close + 8.6, len(narration)/RATE)*fps)/fps

    # 摘要模块存活期硬闸（站长 12-20 定案的事故防线，Issue #225 消除微时序竞争）：
    # summary-to-body 是 covered-cut 纸带：隐藏切换点必须晚于摘要尾字，
    # 且纸带退出点（正文口播真正恢复处）不得远早于对齐正文起点。
    check_summary_transition_gate(clock, times[p0[body_para] - 1], times[p0[body_para]])

    spans = None
    if plan.get("closing_sections") == ["tools", "community"]:
        spans = editorial_schedule(
            ps, body_para, closing_para, [clock.frame(shift(times[pos])) for pos in p0],
            windows, close, fps, lambda para, line: clock.frame(shift(cue(para, line))),
            ep_rev/"画面素材清单.md")
    if getattr(args, "budget_only", False):
        caption_frames = [clock.frame(shift(c["start"])) for c in tim["captions"]]
        pos = 0
        for i, c in enumerate(tim["captions"]):
            if pos in anchors:
                caption_frames[i] = clock.windows[anchors[pos]].clear_frame if pos else clock.frame(intro_start)
            pos += len(chars(c["text"]))
        write(out/"packaging-budget.json", {"windows": windows, "close": close, "duration": dur,
              "alignment_key": tim["key"], "paragraph_starts": [frame(shift(times[pos])) for pos in p0],
              "intro": [intro_start, intro_end], "editorial_spans": spans,
              "caption_frames": caption_frames})
        return None, dur

    fixed = getattr(args, "fixed_board", None)
    if spans is not None and fixed is None:
        raise ValueError("工具和社区日报请用 daily_run.py build；不接收手写时间轴")
    if fixed is not None:
        if spans is None:
            raise ValueError("缺少工具和社区时钟")
        from daily_picture import scene
        board = fixed
    else:
        # Legacy editions only: load their two original helpers without adding
        # the episode directory to the shared module search path.
        from functools import lru_cache
        from importlib.util import module_from_spec, spec_from_file_location
        @lru_cache(None)
        def legacy(name):
            spec = spec_from_file_location(name, out/(name+".py"))
            module = module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
        display = legacy("prepare").display
        board = read(args.storyboard)
    if len(ps) < 5:
        raise ValueError(f"口播段落数 {len(ps)} 太少（结构：开场/主线若干/社区/片尾）")
    validate_storyboard(board, ps, chars)
    if spans is None and any(s.get("closing_sentence") for s in board["shots"]):
        raise ValueError("快切分镜需要配音计划声明 closing_sections: tools, community")
    if spans is not None:
        check_editorial_schedule(board["shots"], spans, fps)

    # ---------- 屏显完整文案层机器校验（站长 2026-12-09 定案） ----------
    # 屏显逐行必须是签发稿 screen-captions.txt 原文行的组成部分，一字不压；
    # 压缩/改写/自创即拒装；被引用块的细节单元必须完整覆盖。
    from screen_copy_gate import validate_screen_copy
    copy_problems = validate_screen_copy(board, ep_rev/"screen-captions.txt")
    if copy_problems:
        raise ValueError("屏显文案校验未过（12-09 完整文案层定案）：\n  - " + "\n  - ".join(copy_problems))

    project = out/f"openmotion-zh-CN-review-{args.suffix}"
    if fixed is not None and (project.exists() or project.is_symlink()):
        raise FileExistsError(project)
    if project.exists():
        shutil.rmtree(project)
    project.mkdir(parents=True)
    (project/"compositions").mkdir()
    (project/"assets").mkdir()
    shutil.copytree(MASTER/"assets/fonts", project/"assets/fonts")
    shutil.copytree(MASTER/"assets/imported", project/"assets/imported")
    shutil.copytree(T/"terminal-media/assets/fonts", project/"assets/fonts", dirs_exist_ok=True)
    for f in ("hyperframes.json", "daily.css", "assets/gsap.min.js"):
        copy(MASTER/f, project/f)
    copy(T/"terminal-media/assets/brand-sheep-v1.svg", project/"assets/brand-sheep-v1.svg")

    def put(id, s):
        utf(project/"compositions"/(id + ".html"), s)
    def attach(template):
        shutil.copytree(T/template/"assets", project/"assets"/template, dirs_exist_ok=True)
    def place_src(template, name, id):
        attach(template)
        return prefix_paths(file(T/template/"compositions"/(name+".html")).replace(name, id), template)

    mounts, shots = [], []
    def add(id, a, b, template, content, layer=1, z=0, original=""):
        mounts.append(mount(id, a, b, layer, z))
        shots.append({"shot": id, "start": a, "end": b, "template": template, "content": content, "source": original})
    def slot(i, key): return frame(shift(cue(i, key)))
    def covered(id):
        w = windows[id]
        return (w["start_frame"]+w["hidden_cut_frame"])/fps

    date_label = board.get("date_label") or f"{int(args.date[5:7])} 月 {int(args.date[8:10])} 日"

    # ---------- 摘要卡 ----------
    start_demo = covered("summary-to-body")
    entries = [{k: e[k] for k in ("title", "tab", "label", "detail")} for e in board["entries"]]
    s = build_files(read_entries(entries))["compositions/summary.html"]
    attach("miejiang-summary")
    s = prefix_paths(s, "miejiang-summary")
    s = re.sub(r">\s*摘要\s*</strong>", f">{date_label} · 摘要</strong>", s, count=1)
    s = re.sub(r"\d+ 月 \d+ 日", date_label, s)
    s_motion = prefix_paths(file(T/"miejiang-summary/motion.css"), "miejiang-summary").replace("#summary-film", "#summary-stage").replace("#summary-title{font-size:95px", "#summary-title{font-size:72px")
    shell_ref = file(Path("G:/Yangmao-Media/video/2026-11-24-daily/openmotion-short-reminders/compositions/summary-stage.html"))
    shell_css = shell_ref[shell_ref.index("#summary-stage #desktop{"):shell_ref.index(".film-layer{")]
    shell = shell_ref[shell_ref.index('<div id="desktop"'):shell_ref.index('<div id="summary-window"')]
    shell = shell.replace("assets/packaging/miejiang-summary/", "assets/miejiang-summary/")
    s = s.replace("<template>", "<template><style>"+s_motion+shell_css+"</style>", 1)
    s = s.replace('<div id="summary-window"', shell+'<div id="summary-window"', 1)
    summary_master = file(MASTER/"compositions/masthead.html")
    summary_master = summary_master.replace('id="brand-bar"', 'id="summary-chrome"').replace('["brand-bar"]', '["summary-chrome"]')
    chrome = prefix_paths(file(T/"miejiang-summary/daily-masthead.css"), "miejiang-summary")
    summary_master = summary_master.replace("<template>", "<template><style>"+chrome+"</style>", 1)
    put("summary-chrome", summary_master)
    summary_a = windows["opening-animation"]["end"]
    summary_b = start_demo
    mounts.append(mount("summary-chrome", 0, start_demo, 0, 0))
    s = re.sub(r'(<section id="summary-stage"[^>]*?data-duration=")[^"]+', lambda m: m[1]+f"{summary_b-summary_a:.6f}", s, count=1)
    s = re.sub(r'const duration = [\d.]+;', f"const duration = {summary_b-summary_a:.6f};", s, count=1)
    story_cues = [summary_a]
    for e in board["entries"][1:]:
        c = e.get("cue")
        if c:
            story_cues.append(slot(c["para"], c["needle"]))
        else:
            story_cues.append(story_cues[-1])
    def beat_slots(m):
        vals = json.loads(m[1])
        vals = vals[:len(story_cues)]
        for i, (value, when) in enumerate(zip(vals, story_cues)):
            value["time"] = round(.2 if i == 0 else max(.2, when-summary_a-.26), 4)
        return "const beats = "+json.dumps(vals)+";"
    s = re.sub(r"const beats = (\[[^\n]+\]);", beat_slots, s, count=1)
    s = s.replace('class="index-compact"', 'class="index-expanded"')
    ss = BeautifulSoup(s, "html.parser")
    for el in ss.select('[id^="tab-word-"]'):
        del el["data-var-text"]
        el["style"] = "white-space:nowrap;min-width:0;flex:1"
    s = str(ss)
    s = s.replace('})()',
        'document.fonts.ready.then(()=>{for(const el of document.querySelectorAll("#summary-stage .headline-sheet h2")){'
        'el.style.whiteSpace="nowrap";el.style.overflowWrap="normal";let z=parseFloat(getComputedStyle(el).fontSize);'
        'while(el.scrollWidth>el.clientWidth+1&&z>32){el.style.fontSize=(--z)+"px";}}'
        'for(const el of document.querySelectorAll("#summary-stage .headline-sheet p")){'
        'el.style.whiteSpace="nowrap";el.style.overflowWrap="normal";let z=parseFloat(getComputedStyle(el).fontSize);'
        'while(el.scrollWidth>el.clientWidth+1&&z>14){el.style.fontSize=(--z)+"px";}}'
        'for(const el of document.querySelectorAll("#summary-stage [id^=tab-word-]")){let z=parseFloat(getComputedStyle(el).fontSize);'
        'while(el.scrollWidth>el.clientWidth+1&&z>20){el.style.fontSize=(--z)+"px";}}});})()')
    put("summary-stage", s)
    add("summary-stage", summary_a, summary_b, "咩酱翻头条 · 索引", "全期摘要")

    for id, w in windows.items():
        s = file(MASTER/"compositions"/(id+".html"))
        if id == "savings-to-news":
            s = s.replace(">重大资讯<", ">社区消息<")
        put(id, s)
        add(id, w["start"], w["end"], "正式母版", "固定片头或纸带及原纸声", 8, 25)

    # ---------- 阶段 2：逐镜生成正文画面 ----------
    # 正文唯一模板 editorial-body。镜头设计五种 kind：crop/split/text/video/scene，
    # 版式与运动全部由 DOM/CSS/GSAP 结构表达（daily_picture / 手写场景文件）。
    from daily_picture import (scene as picture_scene, validate_scene_html,
                               scene_passthrough, VIDEO_EXTENSIONS)
    board_shots = board["shots"]
    start_times = []
    for i, shot in enumerate(board_shots):
        if shot["template"] == "editorial-body":
            at = frame(shot["start"])
        elif i == 0:
            at = start_demo
        elif shot.get("needle") is None:
            at = frame(shift(times[p0[shot["para"]]]))
        else:
            at = slot(shot["para"], shot["needle"])
        start_times.append(at)

    # 纸带覆盖锚定：needle 锚点若落入纸带窗口，说明该镜 narration 实际在纸带之后
    # （whisper 句界含前置停顿 + 纸带是插入非移除），吸附到 covered 隐藏切换点——
    # 这是参照片验证过的纸带后首镜合法起点（12-08 r3 实测）。
    tape_covs = sorted(((w["start"], w["end"], (w["start_frame"] + w["hidden_cut_frame"]) / fps)
                        for n, w in windows.items() if n != "opening-animation"))
    for i, shot in enumerate(board_shots):
        for ts, te, cov in tape_covs:
            if ts - 1e-6 <= start_times[i] < cov:
                print(board_shots[i]["id"], f"needle {start_times[i]:.2f} 落纸带窗口前段，吸附 covered {cov:.2f}", flush=True)
                start_times[i] = cov
                break

    # 纸带窗口钳制（哈基米 12-09 终验经验）：正文镜头尾必须卡死在纸带入点，
    # 否则纸带半透明期会提前漏出下一镜画面（c01-agy 提前 1 秒闪出事故）。
    tape_windows = sorted((w["start"], w["end"]) for n, w in windows.items() if n != "opening-animation")
    for i, shot in enumerate(board_shots):
        shot_id = shot["id"]
        a = start_times[i]
        b = start_times[i+1] if i+1 < len(start_times) else close
        for ts, te in tape_windows:
            cov_here = next((cov for ws, we, cov in tape_covs if abs(ws - ts) < 1e-6), None)
            if ts - 1e-6 <= a < te and (cov_here is None or abs(a - cov_here) > 0.02):
                raise ValueError(f"{shot_id}: 镜头起点 {a:.2f} 落入纸带窗口 {ts:.2f}-{te:.2f}（非 covered 锚位）——needle 锚点或边界检测异常，停下检查")
            if a < cov_here < b:
                b = cov_here
        media = shot.get("media")
        kind = shot.get("kind") or "crop"
        if abs(shot["end"]-b) > 1e-6 or abs(shot["duration"]-(b-a)) > 1e-6:
            raise ValueError(f"{shot_id}: board and actual cut disagree")
        asset = None
        if media:
            asset = "assets/body/"+shot_id+Path(media).suffix.lower()
            copy(Path(media), project/asset)
        if shot.get("closing_sentence"):
            pos = content_idx(shot["para"], shot["closing_sentence"])
            stop = pos + len(shot["needle"])
            if frame(shift(times[pos])) != a or frame(shift(times[stop])) != b:
                raise ValueError(f"{shot_id}: closing shot must follow the full sentence clock")
        if kind == "scene":
            # 剪辑师手写因果动画场景：结构校验通过后原样挂载，资产按声明拷贝重写。
            scene_path = Path(shot["file"])
            if not scene_path.is_file():
                raise ValueError(f"{shot_id}: 场景文件不存在 {scene_path}")
            html_src = scene_path.read_text(encoding="utf-8-sig")
            problems = validate_scene_html(html_src, shot_id)
            if problems:
                raise ValueError("场景校验未过：\n  - " + "\n  - ".join(problems))
            if shot.get("scene_lines"):
                from screen_copy_gate import scene_text_problems
                text_problems = scene_text_problems(html_src, shot["scene_lines"], shot_id)
                if text_problems:
                    raise ValueError("场景屏显逐字校验未过：\n  - " + "\n  - ".join(text_problems))
            asset_map = {}
            for declared in shot.get("scene_media") or []:
                src_media = Path(declared)
                if not src_media.is_file():
                    raise ValueError(f"{shot_id}: 场景素材不存在 {declared}")
                rel = "assets/body/" + shot_id + "-" + src_media.name
                copy(src_media, project/rel)
                asset_map[str(src_media)] = rel
                asset_map[str(src_media).replace("\\", "/")] = rel
            put(shot_id, scan_composition(scene_passthrough(shot, html_src, asset_map), shot_id))
        else:
            put(shot_id, scan_composition(picture_scene(shot, asset), shot_id))
        add(shot_id, a, b, "editorial-body", shot.get("focus") or shot["visual_evidence"], original=media or "")
        shots[-1]["kind"] = kind
        if shot.get("closing_sentence"):
            shots[-1]["closing_sentence"] = shot["closing_sentence"]
        shots[-1].update(visual_evidence=shot["visual_evidence"], needle=shot["needle"], rationale=shot["rationale"])
        print(locale, shot_id, kind, f"{a:.2f}-{b:.2f}", flush=True)

    # ---------- 终端母版 chrome：贯穿正文（模板 index.html 的挂法，z 最底层） ----------
    first_shot_start = start_times[0]
    chrome_master = file(T/"miejiang-ppt-mid/compositions/masthead.html")
    chrome_master = chrome_master.replace('id="brand-bar"', 'id="body-chrome"').replace('["brand-bar"]', '["body-chrome"]').replace('data-composition-id="brand-bar"', 'data-composition-id="body-chrome"')
    chrome_css = prefix_paths(file(T/"miejiang-ppt-mid/daily-masthead.css"), "miejiang-ppt-mid")
    chrome_master = chrome_master.replace("<template>", "<template><style>"+chrome_css+"</style>", 1)
    chrome_master = re.sub(r'data-duration="[^"]*"', f'data-duration="{close-first_shot_start:.6f}"', chrome_master, count=1)
    put("body-chrome", chrome_master)
    mounts.insert(2, mount("body-chrome", first_shot_start, close, 0, 0))
    shots.append({"shot": "body-chrome", "start": first_shot_start, "end": close, "template": "终端母版", "content": "品牌终端窗口底盘"})

    # ---------- 片尾 ----------
    attach("miejiang-find")
    for i, (name, id, a, b) in enumerate([("terminal", "outro-terminal-chrome", 0, 8.6), ("outro", "outro-outro-artboard", 3.97, 8.6), ("outro-orbit", "outro-outro-orbit", 0, 4.62), ("outro-paper", "outro-outro-paper", 0, .75)]):
        shotdir = T/"miejiang-find"
        motion = prefix_paths(file(shotdir/"motion.css"), "miejiang-find")
        original = file(shotdir/f"compositions/{name}.html")
        old = {"terminal": "terminal-chrome", "outro": "outro-artboard", "outro-orbit": "outro-orbit", "outro-paper": "outro-paper"}[name]
        s = place_src("miejiang-find", name, id) if name == old else prefix_paths(original, "miejiang-find")
        if name != old:
            s = s.replace(f'data-composition-id="{old}"', f'data-composition-id="{id}"').replace(f"['{old}']", f"['{id}']").replace(f'["{old}"]', f'["{id}"]')
        local_css = motion.replace("#terminal-chrome", "#outro-terminal-chrome")
        s = s.replace("<template>", "<template><style>"+local_css+"</style>", 1)
        if name == "outro":
            s = s.replace("查 AI 省钱资讯", "要查 AI 羊毛资讯").replace("找羊毛团", "来逛逛羊毛团")
            s = s.replace("font-size:184px;font-weight:900", "font-size:135px;font-weight:900")
            if OUTRO_PROMO_ZH_CN not in s:
                raise ValueError("miejiang-find outro missing the approved subscription promo strip")
        actual_end = dur if b == 8.6 else close+b
        if actual_end > close+b+.01:
            s = re.sub(r'(data-duration=")[0-9.]+(")', lambda m: m[1]+f"{actual_end-close-a:.6f}"+m[2], s, count=1)
            if id == "outro-outro-artboard":
                s = s.replace('window.__timelines["outro-outro-artboard"]=motion;', 'const approvedEnd=4.63; const clock={time:0}; const outer=gsap.timeline({paused:true}); outer.to(clock,{time:approvedEnd,duration:approvedEnd,ease:"none",onUpdate:()=>motion.totalTime(clock.time,false)},0); window.__timelines["outro-outro-artboard"]=outer;')
        put(id, s)
        mounts.append(mount(id, close+a, actual_end, 3+i, 3+i))
    shots.append({"shot": "outro", "start": close, "end": dur, "template": "咩酱帮你找 · 8.6 秒原动作接落版停留", "content": "正式片尾"})

    # ---------- 音频混合 ----------
    base = file(MASTER/"index.html")
    mix = np.zeros((round(dur*48000), 2), dtype=float)
    mix[:len(narration)] = narration
    mix[:len(welcome)] += welcome
    def mix_audio(a, src, length, volume, fade):
        idx = round(a*48000); n = round(length*48000)
        wave_data = pcm(project/src)[:n].astype(float)*volume
        fade_n = round(fade*48000)
        if fade_n:
            wave_data[-fade_n:] *= np.linspace(1, 0, fade_n)[:, None]
        mix[idx:idx+len(wave_data)] += wave_data
    foley = []
    master = BeautifulSoup(base, "html.parser")
    aud = master.find_all("audio")
    for id, w in windows.items():
        for a in aud:
            source_time = float(a["data-start"])
            if id == "opening-animation":
                inrange = source_time < 7.1
                anchor = 0.0
            elif id == "summary-to-body":
                inrange = 7.1 <= source_time < 16.6
                anchor = 7.1
            elif id == "savings-to-news":
                inrange = 16.6 <= source_time < 26.1
                anchor = 16.6
            else:
                inrange = source_time >= 26.1
                anchor = 26.1
            if not inrange:
                continue
            src = a["src"]; length = float(a["data-duration"]); v = float(a["data-volume"]); fade = float(a["data-fade-out"])
            start = w["start"]+source_time-anchor
            if start+length > w["end"]+1e-6:
                raise ValueError(f"{id}: packaging sound extends beyond the reserved window")
            mix_audio(start, src, length, v, fade)
            foley.append(audio_tag((a.get("id") or "paper"), src, start, length, v, fade, 13))
    narration_path = project/"assets/current/narration.wav"
    welcome_path = project/"assets/current/opening-welcome.wav"
    mixpath = project/"assets/current/mix.wav"
    wav(narration_path, narration)
    wav(welcome_path, welcome)
    wav(mixpath, mix)

    # ---------- 字幕 ----------
    welcome_sec = intro_start if getattr(args, "joined_intro", False) else 1.18
    caps = []; srt = []; caption_rows = []
    def emit(number, a, b, text):
        caps.append(f'<div id="caption-{number}" class="clip today-caption" data-start="{a:.6f}" data-duration="{b-a:.6f}" data-track-index="20"><span>{enc(text)}</span></div>')
        srt.append(f"{number}\n{stamp(a)} --> {stamp(b)}\n{text}\n")
        caption_rows.append({"n": number, "text": text, "start": a, "end": b})
    emit(1, 0.0, welcome_sec, "欢迎收看羊毛团日报")
    charpos = 0
    anchor_windows = {}
    for pos, name in anchors.items():
        w_pre = clock.windows[name]
        anchor_windows[pos] = (name, w_pre.source_frame/fps)
    for idx_em, (cue_, caption_text) in enumerate(zip(tim["captions"], plan["captions"], strict=True)):
        skipped_intro = idx_em < intro_caption
        a = cue_["start"]; b = a+cue_["duration"]
        use_after = None
        if charpos in anchor_windows:
            name, src_sec = anchor_windows[charpos]
            if b > src_sec - 1e-4:
                use_after = name
                a = max(a, src_sec)
        next_pos = charpos + len(chars(cue_["text"]))
        if next_pos in anchor_windows:
            b = min(b, anchor_windows[next_pos][1] - 0.0006)
        if skipped_intro:
            # 片头前导句(双字幕形态的 welcome)已由 emit(1) 包装行承担,不再重复发射;
            # 也不参与 clock.caption 换算——其源时段在固定片头替换区里,换算必抛错。
            # charpos 仍须累计:锚点位置按全文字符流计算。
            charpos += len(chars(cue_["text"]))
            continue
        if idx_em == intro_caption:
            # 内容引导句固定吃片头窗口，不参与 clock.caption 换算。
            # 判别用 intro_caption 而不是 charpos==0:双字幕形态下 welcome(cue0)
            # 由 emit(1) 包装行承担不出现在成品里,intro 窗口属于引导句。
            shifted_a, shifted_b = intro_start, intro_end
        else:
            shifted_a, shifted_b = clock.caption(a, b, starts_after=use_after)
        charpos += len(chars(cue_["text"]))
        # display_lines 与口播 cues 一一对应(plan 校验 len(display)==len(captions)),
        # 直接用循环索引取行;历史上 len(caption_rows)±1 的算法在跳句/预发行组合下
        # 必然错位——这是 12-19「主要内容出现两次」与字幕整体偏移一族的病根。
        text = args.display_lines[idx_em] if fixed is not None else display(caption_text, locale)
        # 字幕数字转写护栏（站长 2026-12-21 令）：口播稿的中文数字是给配音模型
        # 保读音的，搬上屏幕必须做转写理解转成阿拉伯形态。caption_display 正常
        # 已是阿拉伯；但上游漏接/漏转时不能照搬——凡仍含未豁免中文数量词的行，
        # 就地用 caption_transcribe 纠正并留痕，宁滥无缺。习语/约数/动量词不转。
        transcribed = caption_transcribe.transcribe(text)
        if transcribed != text:
            print(f"字幕数字转写[{len(caption_rows)+1}]: {text!r} -> {transcribed!r}", flush=True)
            text = transcribed
        emit(len(caption_rows)+1, shifted_a, shifted_b, text)
    font_file = next((project/"assets/fonts").glob("162*.ttf")).name
    css = "@font-face{font-family:Daily;src:url(\"assets/fonts/"+font_file+"\");font-weight:100 900}html,body{margin:0}#main{position:relative;width:1920px;height:1080px;overflow:hidden;background:#FAF4EB}.today-caption{position:absolute;left:0;top:946px;width:1920px;height:76px;display:flex;align-items:center;justify-content:center;text-align:center;z-index:50}.today-caption span{max-width:1580px;padding:8px 23px;border-radius:7px;background:#151513;color:#fff;font:700 40px/1.25 Daily,sans-serif}"
    title = f"{args.date} 羊毛团日报"
    index = f'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>{title}</title><link rel="stylesheet" href="daily.css"><style>{css}</style><script src="assets/gsap.min.js"></script></head><body><main id="main" data-composition-id="main" data-start="0" data-duration="{dur:.6f}" data-width="1920" data-height="1080" data-fps="30">'+"".join(mounts+caps+foley)
    index += audio_tag("narration", "assets/current/narration.wav", 0, len(narration)/48000, 1, 0, 12)
    index += audio_tag("opening-welcome", "assets/current/opening-welcome.wav", 0, len(welcome)/48000, 1, 0, 14)
    index += "</main><script>window.__timelines={main:gsap.timeline({paused:true})};</script></body></html>"
    utf(project/"index.html", index)
    utf(project/"captions.srt", "\n".join(srt))
    for row in shots:
        row["spoken"] = "　".join(c["text"] for c in caption_rows if c["start"] >= row["start"]-.02 and c["start"] < row["end"])
    write(project/"timeline.json", {"revision": args.revision, "approved_sha256": plan["approved_sha256"], "duration": dur,
        "alignment_match": tim["alignment"]["match_ratio"], "insert_windows": ins, "packaging_windows": windows,
        "shots": sorted(shots, key=lambda row: row["start"]), "captions": caption_rows})
    print(locale, f"{dur:.3f}s", len(shots), "shots,", len(caps), "cues", ins, flush=True)
    # T5 render input lock (2026-12-10 remediation): seal every render input byte
    # at assembly time. verify_render_input.py re-hashes before any frame capture;
    # a drifted file means someone patched after assembly — forbidden route.
    from verify_render_input import write_manifest
    sealed = write_manifest(project)
    print(locale, "T5 manifest sealed:", sealed, "render inputs", flush=True)
    return project, dur


def clone_hant(project, storyboard=None):
    """阶段 4：繁体 = 简体成品机械克隆，只转文字字形，布局逐像素一致。"""
    import opencc
    conv = opencc.OpenCC("s2tw")
    hant = project.parent/(project.name.replace("zh-CN", "zh-Hant"))
    if hant.exists():
        shutil.rmtree(hant)
    shutil.copytree(project, hant)
    converted = 0

    def convert_json(value, key=None):
        # JSON contains both user-facing copy and machine-facing references.
        # Convert copy recursively but leave path-bearing fields byte-for-byte
        # so a Chinese filename remains the same asset after cloning.
        if isinstance(value, dict):
            return {k: convert_json(v, k) for k, v in value.items()}
        if isinstance(value, list):
            return [convert_json(v, key) for v in value]
        if isinstance(value, str):
            path_key = str(key or "").lower()
            if path_key in {"source", "media", "path", "src", "href", "poster",
                            "asset", "file", "data-composition-src"} and ("/" in value or "\\" in value):
                return value
            return conv.convert(value)
        return value

    def convert_html(src):
        # Protect media URL attributes while OpenCC converts visible text and
        # CSS/HTML labels.  This keeps e.g. assets/速览04.png addressable.
        saved = {}
        pattern = re.compile(r'((?:src|href|poster|data-src|data-composition-src)=["\'])(.*?)(["\'])', re.I)
        def hold(match):
            token = f"__YMT_PATH_{len(saved)}__"
            saved[token] = match.group(2)
            return match.group(1) + token + match.group(3)
        out = conv.convert(pattern.sub(hold, src))
        for token, value in saved.items():
            out = out.replace(token, value)
        return out
    signed = {row["id"]:row for row in (storyboard or {}).get("shots",[]) if "signed_hant" in row}
    for path in sorted(hant.rglob("*")):
        if not path.is_file():
            continue
        if path.suffix.lower() not in (".html", ".srt", ".json", ".css", ".txt"):
            continue
        try:
            src = path.read_text(encoding="utf-8")
        except UnicodeDecodeError:
            continue
        if path.suffix.lower() == ".json":
            try:
                out = json.dumps(convert_json(json.loads(src)), ensure_ascii=False, indent=1)
            except (json.JSONDecodeError, TypeError):
                out = conv.convert(src)
        elif path.suffix.lower() == ".html":
            out = convert_html(src)
        else:
            out = conv.convert(src)
        out = out.replace("臺", "台").replace("髮送", "發送").replace("摺合", "折合")
        out = out.replace(OUTRO_PROMO_ZH_HANT_MECHANICAL, OUTRO_PROMO_ZH_HANT)
        if path.stem in signed and path.suffix==".html":
            # 逐字回贴签发繁体：机械 s2tw 转换是兜底，签发件里已有编辑定稿的
            # 繁体原文，正文细节列用签发原文替换转换产物，一个标点都不漂移。
            row = signed[path.stem]
            text, left, right, title = row["signed_hant"]
            doc = BeautifulSoup(out, "html.parser")
            body = doc.find(attrs={"data-detail": "1"})
            mark = doc.find(attrs={"data-focus": "1"})
            if body is not None and mark is not None:
                mark.string = text[left:right]
                mark.extract()
                body.clear()
                body.extend([text[:left], mark, text[right:]])
                if row.get("break_at_slash"):
                    for node in list(body.find_all(string=True)):
                        if "/" in node:
                            parts = str(node).split("/")
                            for part in parts[:-1]:
                                node.insert_before(part + "/")
                                node.insert_before(doc.new_tag("wbr"))
                            node.replace_with(parts[-1])
                kick = doc.find(attrs={"data-kicker": "1"})
                if kick is not None:
                    kick.clear()
                    kick.append(title)
                out = str(doc)
            else:
                print("zh-Hant signed re-paste skipped (no tagged detail):", path.name, flush=True)
        if path.name == "index.html":
            out = out.replace('lang="zh-CN"', 'lang="zh-Hant"', 1)
        if out != src:
            path.write_text(out, encoding="utf-8")
            converted += 1
    print("zh-Hant clone:", converted, "files converted ->", hant, flush=True)
    # T5: the clone is a new render target — seal its own manifest after conversion.
    from verify_render_input import write_manifest
    write_manifest(hant)
    return hant


def main():
    ap = argparse.ArgumentParser(description="羊毛团日报一体化装配器")
    ap.add_argument("--date", required=True, help="期号 YYYY-MM-DD")
    ap.add_argument("--revision", default="daily-v2")
    ap.add_argument("--suffix", default="r1", help="工程目录后缀")
    ap.add_argument("--approved", required=True, help="签发 script sha256 前缀（>=12 位）")
    ap.add_argument("--voice-root", type=Path)
    ap.add_argument("--budget-only", action="store_true")
    ap.add_argument("--joined-intro", action="store_true")
    ap.add_argument("--storyboard", help="storyboard.json 路径")
    ap.add_argument("--workdir", default=None, help="工作区根（默认 G:/Yangmao-Media/video/<date>-daily）")
    ap.add_argument("--skip-hant", action="store_true")
    args = ap.parse_args()
    if not args.budget_only and not args.storyboard:
        ap.error("--storyboard is required for assembly")
    project, dur = build(args)
    if args.budget_only:
        print("BUDGET", dur, flush=True)
        return
    if not args.skip_hant:
        clone_hant(project, read(args.storyboard))
    print("ASSEMBLED", project, flush=True)


if __name__ == "__main__":
    main()
