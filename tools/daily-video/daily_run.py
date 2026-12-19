"""Fixed daily production after aligned narration. No episode code or manual cut times."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import date
from pathlib import Path

import assemble_daily as assembly
from common import chars
from openmotion_daily_gate import fingerprint, probe_video
from verify_render_input import verify

HERE = Path(__file__).resolve().parent
SCANNER = HERE/"flashscan.py"
TOOLS = [HERE / name for name in (
    "daily_run.py", "daily_picture.py", "assemble_daily.py", "openmotion_packaging.py",
    "openmotion_summary.py", "openmotion_daily_gate.py", "check_packaging_cues.py",
    "daily_storyboard.py", "daily_visual_check.py", "screen_copy_gate.py", "common.py",
    "verify_render_input.py", "render-edition.mjs")] + [SCANNER]
LOCK = HERE / "daily-tools.sha256.json"
PACKAGING = [assembly.MASTER / name for name in (
    "index.html","hyperframes.json","daily.css","compositions/opening-animation.html","compositions/masthead.html",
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
        key = p.name if p in TOOLS else p.as_posix().removeprefix(HERE.as_posix()+"/")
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
    # A signed section opener can be shorter than two seconds. Keep it as one
    # shot when it is at least 1.5 seconds; only reject narration that cannot
    # be shown legibly at all.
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


def layout(plan, timing, budget):
    require(plan.get("closing_sections") == ["tools", "community"] and
            timing["key"] == budget["alignment_key"], "快切结构或配音时钟不匹配")
    frames = budget["caption_frames"]
    ps = plan["paragraphs"]
    captions = timing["captions"]
    require(len(frames) == len(captions) == len(plan["caption_display"]), "字幕数不一致")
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
                row["captions_key"] = f"主线{para-budget['editorial_spans'][0]['para']+1:02}"
            shots.append(row)
    return shots


def signed_rows(folder):
    def rows(name):
        return [line.split("｜",1) for line in assembly.file(folder/name).splitlines() if "｜" in line]
    return list(zip(rows("screen-captions.txt"), rows("screen-captions-zh-hant.txt"), strict=True))


def compose(shots, choices, rows, sources):
    require(set(choices) == {s["id"] for s in shots if not s.get("section")}, "画面编号缺失或多余")
    used = set()
    shown = set()
    material_key_aliases = {"主线05": "主线03"}
    for s in shots:
        sid = s["id"]
        if s.get("section"):
            s.update(rationale=s["section"], visual_evidence=s["section"])
            continue
        item = choices[sid]
        if s.get("closing_sentence") or "source" in item:
            keys = {"crop"} if s.get("closing_sentence") else {"source","crop"}
            require(set(item) == keys, f"{sid}: 截图只允许 {keys}")
            if "source" in item:
                source_key = material_key_aliases.get(s["captions_key"], s["captions_key"])
                require(source_key in sources, f"{sid}: 素材主线未登记")
                require(item["source"] in sources[source_key], f"{sid}: 素材不属于本条主线")
                s.update(media=item["source"], focus=Path(item["source"]).stem)
                if source_key.startswith("主线"):
                    shown.add(source_key)
            crop = item["crop"]
            require(isinstance(crop,list) and len(crop)==3 and
                    all(type(v) in (int,float) and 0 <= v <= 1 for v in crop) and crop[2]>0,
                    f"{sid}: 取景参数无效")
            s["crop"] = crop
        else:
            require(set(item)=={"line","focus","hant"}, f"{sid}: 只能选取签发原文，禁止改时码和模板")
            number = item["line"]
            require(type(number) is int and 1 <= number <= len(rows), f"{sid}: 无效屏显行")
            (key,cn),(twkey,tw) = rows[number-1]
            raw_captions_key = s["captions_key"]
            captions_key = material_key_aliases.get(raw_captions_key, raw_captions_key)
            if key != captions_key:
                # Legacy mainline aliases also carried the old numeric row. Resolve
                # that row by its mapped key instead of accepting a different line.
                require(raw_captions_key in material_key_aliases, f"{sid}: 简繁条目不匹配")
                candidates = [
                    (index + 1, row)
                    for index, row in enumerate(rows)
                    if row[0][0] == captions_key
                    and row[1][0].replace("線", "线") == captions_key
                ]
                require(len(candidates) == 1, f"{sid}: 简繁条目不匹配")
                number, ((key,cn),(twkey,tw)) = candidates[0]
            require(key == captions_key and twkey.replace("線","线") == key, f"{sid}: 简繁条目不匹配")
            focus, hant = item["focus"],item["hant"]
            for phrase, text in ((focus,cn),(hant,tw)):
                require(isinstance(phrase,str) and phrase.strip() and phrase in text, f"{sid}: 重点不在签发原文")
            l, u = cn.index(focus), tw.index(hant)
            s.update(fields={"detail":cn}, focus=focus, span=[l,l+len(focus)],
                     signed_hant=[tw,u,u+len(hant),hant])
            used.add(number)
        s["rationale"] = s["visual_evidence"] = s["focus"]+"："+s["spoken"]
    missing = [i for i,((key,_),_) in enumerate(rows,1) if key.startswith("主线") and i not in used]
    require(not missing, f"未展示主线屏显行：{missing}")
    missing_sources = {key for (key,_),_ in rows if key.startswith("主线")}-shown
    require(not missing_sources, f"未展示主线原图：{sorted(missing_sources)}")
    return shots


def inventory(folder):
    result = {}
    for label, target in assembly.material_manifest(folder/"画面素材清单.md"):
        if not label.startswith("主线"):
            continue
        path = Path(target)
        if not path.is_absolute():
            path = assembly.R / path
        path = path.resolve()
        require(path.is_file(),f"缺图，报 CEO：{path}")
        result.setdefault(label,[]).append(str(path))
    return result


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
    presentation = design.with_name("presentation.json")
    if presentation.exists():
        files.append(presentation)
    return {p.name:digest(p) for p in files}


def run(args):
    check_tools()
    day = date.fromisoformat(args.date).isoformat()
    require(re.fullmatch(r"daily-v[1-9]\d*",args.revision) and re.fullmatch(r"cut\d+",args.cut),
            "版本格式：daily-v2 / cut01")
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
            assembly.write(out/"guide.json",dict(shots=shots,rows=rows,sources=sources))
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
        require(len(display)==len(plan["captions"]) and all(isinstance(c,str) and c.strip()
                and len(c)<=32 for c in display), "显示字幕不完整")
        require(all(set(e)=={"title","tab","label","detail","cue"} and set(e["cue"])=={"para","needle"}
                    and e["cue"]["para"]==1 and chars(e["cue"]["needle"]) and chars(e["cue"]["needle"]) in chars(plan["paragraphs"][1])
                    for e in entries), "摘要必须引用本期摘要口播")
        positions = [chars(plan["paragraphs"][1]).index(chars(e["cue"]["needle"])) for e in entries]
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
    renderer = ["--renderer",HERE/"render-edition.mjs","--workers","4"]
    videos = [dest/f"{day}-yangmao-zh-CN.mp4", dest/"YouTube-繁中"/f"{day}-yangmao-zh-Hant.mp4",
              dest/f"{day}-yangmao-X.mp4"]
    if args.stage=="export":
        require(assembly.read(out/"preview-inputs.json")==[fingerprint(p) for p in projects],
                "预览后工程已变化")
        cover=dest/"cover-16x9.png"
        from PIL import Image
        with Image.open(cover) as im:
            require(im.size==(1920,1080), "需要 1920×1080 横版封面")
        for lang,p in zip(("CN","Hant"),projects):
            require(completed(out/f"phone-{lang}.mp4",fingerprint(p),"preview"),
                    f"{lang}: 缺少手机预览")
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
        x_key = hashlib.sha256((digest(videos[0])+digest(cover)).encode()).hexdigest()
        if not completed(videos[2],x_key,"video"):
            gate("x",projects[0],"--standard",videos[0],"--cover",cover,"--video",videos[2])
            assembly.write(videos[2].with_suffix(".openmotion.json"),
                           dict(project_sha256=x_key,video_sha256=digest(videos[2])))
        for lang,v in zip(("CN","Hant","X"),videos):
            log = subprocess.check_output([sys.executable,"-X","utf8",SCANNER,v],text=True)
            (out/f"flash-{lang}.log").write_text(log,encoding="utf8")
            require(f"frames: {probe_video(v)['nb_frames']}\n" in log and "FLASH-SCAN PASS" in log,
                    f"{lang}: 闪帧扫描未覆盖全部帧")
        print(dest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage",choices=["plan","build","preview","export"])
    for key in ("date","revision","approved","cut"):
        parser.add_argument("--"+key,required=True)
    parser.add_argument("--review")
    run(parser.parse_args())
