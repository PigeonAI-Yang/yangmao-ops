"""Daily assembly from the fixed production clock. Run daily_run.py."""
from pathlib import Path
import hashlib, html, json, math, re, shutil, subprocess, wave
import numpy as np
from bs4 import BeautifulSoup

R = Path("J:/PigeonYang/yangmao-web")
HERE = Path(__file__).resolve().parent
T = HERE/"video/templates/openmotion-projects"
MASTER = HERE/"video/templates/daily-openmotion-v1"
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


def material_manifest(path):
    """Read both the legacy pipe table and the current numbered path list."""
    rows = []
    section = None
    pending_main = None
    for raw in Path(path).read_text(encoding="utf-8-sig").splitlines():
        line = raw.strip()
        if line.startswith("## "):
            if "主线" in line:
                section = "main"
            elif "工具" in line:
                section = "tools"
            elif "社区" in line:
                section = "community"
            else:
                section = None
            pending_main = None
            continue
        cells = [v.strip() for v in line.split("|")]
        if len(cells) >= 5 and re.fullmatch(r"(主线|快讯|工具|速览|社区)0*\d+", cells[1]):
            key, target = cells[1], cells[3].strip("`")
            rows.append((key, target))
            continue
        match = re.match(r"\d+\.\s+\*\*(主线|快讯|工具|速览|社区)0*(\d+)[^*]*\*\*(?:.*?`([^`]+)`)?", line)
        if match:
            kind, number, target = match.groups()
            key = f"{kind}{int(number):02d}"
            pending_main = key if kind == "主线" and not target else None
            if target:
                rows.append((key, target))
            continue
        if section == "main" and line.startswith("-"):
            target = re.search(r"`([^`]+)`", line)
            if target and pending_main:
                rows.append((pending_main, target.group(1)))
    return rows


def validate_storyboard(board, ps, chars_fn):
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
        tpl = shot.get("template")
        if tpl == "editorial-body":
            rapid = shot.get("closing_sentence")
            if rapid:
                if (shot["para"] not in (len(ps)-3, len(ps)-2) or not shot.get("media")
                        or rapid not in ps[shot["para"]].splitlines()[1:]
                        or chars_fn(rapid) != shot["needle"]):
                    problems.append(f"{sid}: expected a complete closing sentence and its screenshot")
            if not ((shot["duration"] > 0 if rapid else 2 <= shot["duration"] <= 4.5) and shot["visual_evidence"] and shot["needle"] in chars_fn(ps[shot["para"]])):
                problems.append(f"{sid}: invalid editorial timing, evidence or anchor")
            if shot.get("media") and not Path(shot["media"]).is_file():
                problems.append(f"{sid}: missing source")
            continue
        problems.append(f"{sid}: only generated editorial shots are allowed")
    if problems:
        raise ValueError("storyboard 校验未过：\n  - " + "\n  - ".join(problems))


def editorial_schedule(ps, body, closing, starts, windows, close, fps, line_frame, manifest):
    """Derive fixed boundaries from the actual narration clock, never from board offsets."""
    def covered(name):
        w = windows[name]
        return w["start_frame"] + w["hidden_cut_frame"]

    media = {}
    for label, target in material_manifest(manifest):
        m = re.fullmatch(r"(快讯|工具|速览|社区)0*(\d+)", label)
        if not m:
            continue
        key = (closing + int(m[1] in ("速览", "社区")), int(m[2]))
        if key in media:
            continue
        target_path = Path(target)
        if not target_path.is_absolute():
            target_path = R / target_path
        media[key] = str(target_path.resolve())

    spans = []
    for para in range(body, len(ps)-1):
        a = starts[para]
        if para == body:
            a = covered("summary-to-body")
        if para == closing:
            a = covered("savings-to-news")
        z = starts[para+1] if para+1 < len(ps)-1 else round(close*fps)
        if para+1 == closing:
            z = windows["savings-to-news"]["start_frame"]
        lines = ps[para].splitlines() if para >= closing else [ps[para]]
        if para >= closing and len(lines) < 6:
            raise ValueError(f"第 {para} 段缺少串词或不足五条快切")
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
    from daily_storyboard import check_editorial_progress
    check_editorial_progress([
        dict(shot=s["id"], content=s.get("focus") or s.get("visual_evidence", ""),
             start=s["start"], end=s["end"], source=s.get("media"),
             closing_sentence=s.get("closing_sentence")) for s in shots
    ])


def build(args):
    locale = "zh-CN"
    ep_rev = R/"video/episodes"/args.date/"revisions"/args.revision
    workroot = Path(args.workdir) if args.workdir else Path("G:/Yangmao-Media/video")/f"{args.date}-daily"
    out = workroot/args.revision
    from common import chars, timing_key
    from openmotion_summary import build_files, read_entries
    from openmotion_packaging import NarrationClock, quiet_resume_frame, read_packaging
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
        lo = max(0, int((estimate-.45)*100))
        hi = min(len(rms), int((estimate+.36)*100))
        active = rms >= 280
        hits = []
        for j in range(max(4, lo), hi-2):
            if active[j:j+3].all() and not active[j-4:j].any():
                hits.append(j)
        if not hits:
            print(locale, name, "no clear onset near", round(estimate, 3), flush=True)
            return round(estimate*fps)
        winner = min(hits, key=lambda j: abs(j/100 - estimate))
        return int(winner*fps/100)

    # Daily voice plans exist in two signed shapes. Older plans keep only the
    # fixed intro in paragraphs[0]; current plans keep the welcome sentence
    # and the fixed intro together while timings still expose two captions.
    joined_intro = getattr(args, "joined_intro", False)
    fixed_intro = "以下是今天的主要内容。"
    if joined_intro:
        if chars(ps[0]) == chars(fixed_intro) and tim["captions"][0]["text"] == ps[0]:
            body_para = 2
            intro_caption = 0
            body_caption = 1
        elif len(tim.get("captions", [])) >= 3 and chars(ps[0]) == chars(
                tim["captions"][0]["text"] + tim["captions"][1]["text"]
        ) and chars(tim["captions"][1]["text"]) == chars(fixed_intro):
            body_para = 1
            intro_caption = 1
            body_caption = 2
        else:
            raise ValueError("Unexpected daily intro")
    else:
        body_para = 2 if chars(ps[0]) == chars(fixed_intro) else 1
        intro_caption = 0
        body_caption = 1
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
        floor = 32768*10**(-40/20)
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
    if fixed is None:
        raise ValueError("工具和社区日报请用 daily_run.py build；不接收手写时间轴")
    if fixed is not None:
        if spans is None:
            raise ValueError("缺少工具和社区时钟")
        from daily_picture import scene
        board = fixed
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
    if project.exists() or project.is_symlink():
        raise FileExistsError(project)
    project.mkdir(parents=True)
    (project/"compositions").mkdir()
    (project/"assets").mkdir()
    shutil.copytree(R/"video/templates/daily-openmotion-v1"/"assets/fonts", project/"assets/fonts")
    shutil.copytree(R/"video/templates/daily-openmotion-v1"/"assets/imported", project/"assets/imported")
    shutil.copytree(R/"video/templates/openmotion-projects"/"terminal-media/assets/fonts", project/"assets/fonts", dirs_exist_ok=True)
    for f in ("hyperframes.json", "daily.css", "assets/gsap.min.js"):
        copy((R if f.startswith("assets/") else HERE)/"video/templates/daily-openmotion-v1"/f, project/f)
    copy(R/"video/templates/openmotion-projects/terminal-media/assets/brand-sheep-v1.svg", project/"assets/brand-sheep-v1.svg")

    def put(id, s):
        utf(project/"compositions"/(id + ".html"), s)
    def attach(template):
        shutil.copytree(R/"video/templates/openmotion-projects"/template/"assets", project/"assets"/template, dirs_exist_ok=True)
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
        'el.style.whiteSpace="nowrap";let z=parseFloat(getComputedStyle(el).fontSize);'
        'while(el.scrollWidth>el.clientWidth+1&&z>32){el.style.fontSize=(--z)+"px";}}'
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

    # ---------- 阶段 2：逐镜填充 ----------
    board_shots = board["shots"]
    start_times = [frame(shot["start"]) for shot in board_shots]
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
        template = shot["template"]
        a = start_times[i]
        b = start_times[i+1] if i+1 < len(start_times) else close
        for ts, te in tape_windows:
            cov_here = next((cov for ws, we, cov in tape_covs if abs(ws - ts) < 1e-6), None)
            if ts - 1e-6 <= a < te and (cov_here is None or abs(a - cov_here) > 0.02):
                raise ValueError(f"{shot_id}: 镜头起点 {a:.2f} 落入纸带窗口 {ts:.2f}-{te:.2f}（非 covered 锚位）——needle 锚点或边界检测异常，停下检查")
            if a < ts < b:
                b = ts
        if b - a < 2.0 and not shot.get("closing_sentence"):
            raise ValueError((shot_id, a, b, "shot too short"))
        media = shot.get("media")
        if template == "editorial-body":
            if abs(shot["end"]-b)>1e-6 or abs(shot["duration"]-(b-a))>1e-6:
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
            put(shot_id,scene(shot,asset))
            add(shot_id,a,b,template,shot.get("focus") or shot["visual_evidence"],original=media or "")
            if shot.get("closing_sentence"):
                shots[-1]["closing_sentence"] = shot["closing_sentence"]
            shots[-1].update(visual_evidence=shot["visual_evidence"],needle=shot["needle"],rationale=shot["rationale"])
            continue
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
    for cue_, caption_text in zip(tim["captions"], plan["captions"], strict=True):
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
        shifted_a, shifted_b = clock.caption(a, b, starts_after=use_after)
        if charpos == 0:
            shifted_a, shifted_b = intro_start, intro_end
        charpos += len(chars(cue_["text"]))
        text = args.display_lines[len(caption_rows)-1]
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
        raise FileExistsError(hant)
    shutil.copytree(project, hant)
    converted = 0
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
        out = conv.convert(src).replace("臺", "台").replace("髮送", "發送").replace("摺合", "折合")
        if path.stem in signed and path.suffix==".html":
            row = signed[path.stem]
            text, left, right, title = row["signed_hant"]
            doc = BeautifulSoup(out, "html.parser")
            mark = doc.find("b")
            body = mark.parent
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
            body.parent.find("div").string = title
            out = str(doc)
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
