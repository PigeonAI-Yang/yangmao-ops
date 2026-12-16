"""Check the mounted daily compositions, upstream image inventory and display copy."""
import hashlib
import json
import re
from functools import lru_cache
from pathlib import Path
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

from playwright.sync_api import sync_playwright


PACKAGING = {"opening-animation", "summary-stage", "summary-chrome", "summary-to-body",
             "savings-to-news", "news-to-site", "outro", "body-chrome"}
IMAGE_TYPES = {".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".bmp", ".svg"}
NUM = "〇零一二兩三四五六七八九十百千萬億"
QUANTITY = re.compile(
    rf"百分之[{NUM}]+|第[{NUM}]+(?!方)|[{NUM}]+點[{NUM}]+|"
    rf"(?<![\d.])[零一二兩三四五六七八九十百千][{NUM}]*\s*"
    r"(?:美元|英鎊|元|塊|次(?!性)|輪|題|組|項|道|條|款|種|個|天|小時|年|月|倍|%|GB|TB|MB|tokens?\b)"
    rf"|[二兩三四五六七八九十百千][{NUM}]*[萬億]", re.I)


@lru_cache(maxsize=1)
def simplified_only():
    import opencc
    directory = Path(opencc.__file__).parent / "dictionary"
    # Shared characters such as 台、后、里 are also legitimate Traditional text.
    def entries(name):
        return (line.split("\t") for line in (directory / name).read_text(encoding="utf-8").splitlines()
                if "\t" in line)
    traditional = {c for name in ("TWVariants.txt", "HKVariants.txt") for _, variants in entries(name)
                   for c in variants.split()}
    return {key for key, targets in entries("STCharacters.txt") if key not in targets.split()} - traditional


def copy_errors(label, text):
    simp = "".join(sorted(set(text) & simplified_only()))
    numeric_text = re.sub(r"千萬(?=別|用虛擬卡)", "務必", text)
    numbers = list(dict.fromkeys(m[0] for m in QUANTITY.finditer(numeric_text)))
    return ([f"{label} 简体字：{simp}"] if simp else []) + (
        [f"{label} 数量未转阿拉伯数字：{', '.join(numbers)}"] if numbers else [])


def check_mix(sequence):
    count = sum(k == "rows" for _, k in sequence)
    kinds = {k for _, k in sequence} - {"rows", "other"}
    issues = []
    if not sequence or 100 * count > 35 * len(sequence):
        issues.append(f"纯文字 rows {count}/{len(sequence)}，上限 35%")
    longest, run = [], []
    for shot, kind in sequence:
        run = run + [shot] if kind == "rows" else []
        if len(run) > len(longest):
            longest = run
    if len(longest) > 2:
        issues.append(f"连续 rows {len(longest)} 镜（{longest[0]} 至 {longest[-1]}），上限 2")
    if len(kinds) < 3:
        issues.append(f"非 rows 模板只有 {len(kinds)} 种：{', '.join(sorted(kinds))}，至少 3 种")
    return issues


def checksum(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


# Compositions use a <template> and resolve asset URLs relative to the project index.
# Mount that template at the delivery viewport. Do not run composition JS or load remote assets.
INSPECT = """async ({id}) => {
    const t = document.querySelector('template');
    if (t) {
        const fragment = t.content.cloneNode(true);
        fragment.querySelectorAll('script').forEach(s => s.remove());
        document.body.append(fragment);
    }
    const root = [...document.querySelectorAll('[data-composition-id]')]
        .find(el => el.dataset.compositionId === id);
    if (!root) throw Error('Missing composition root: '+id);
    const visible = el => {
        if (!el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
        let {left:l,right:r,top:t,bottom:b}=el.getBoundingClientRect();
        for(let p=el.parentElement;p;p=p.parentElement){
            const s=getComputedStyle(p), box=p.getBoundingClientRect();
            if(/hidden|clip|auto|scroll/.test(s.overflowX)){l=Math.max(l,box.left);r=Math.min(r,box.right);}
            if(/hidden|clip|auto|scroll/.test(s.overflowY)){t=Math.max(t,box.top);b=Math.min(b,box.bottom);}
        }
        return Math.min(innerWidth,r)>Math.max(0,l) && Math.min(innerHeight,b)>Math.max(0,t);
    };
    const imgs=[...root.querySelectorAll('img')];
    await Promise.all(imgs.map(i=>i.decode().catch(()=>{})));
    const shown=imgs.filter(i=>i.naturalWidth && visible(i));
    const visual=root.querySelector('.visual') || root;
    const types=[['split','.split'],['price-table','.price-table'],['steps','.steps'],
                 ['quote','.evidence'],['figure','.large-number']];
    const has=s=>[...visual.querySelectorAll(s)].some(visible);
    const kind=types.find(([k,s])=>has(s) && (k!=='split'||shown.some(i=>i.closest('.split'))))?.[0] ||
        (shown.some(i=>visual.contains(i))?'photo':has('.band')?'rows':'other');
    const yellow=v=>{const rgb=v.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
        return rgb && Number(rgb[4]??1)>.15 && +rgb[1]>150 && +rgb[2]>110 && +rgb[2]-rgb[3]>48};
    const painted=[];
    for(const e of visual.querySelectorAll('*')){
        if(!visible(e)||!e.textContent.trim()||e.closest('.titlebar,.slot-kicker,.category,.brand-art'))continue;
        const check=p=>{const s=getComputedStyle(e,p);return yellow(s.backgroundColor) ||
            (s.backgroundImage.startsWith('linear-gradient') && (s.backgroundImage.match(/rgba?\([^)]+\)/g)||[]).some(yellow))};
        if(check(null) || ['::before','::after'].some(p=>{const s=getComputedStyle(e,p);
            return !['none','normal'].includes(s.content) && parseFloat(s.height)>parseFloat(s.fontSize)*.18 && check(p)}))
            painted.push(e.textContent.trim().slice(0,30));
    }
    return {kind, images:shown.map(i=>i.currentSrc), text:root.innerText, painted};
}"""


def sample_underlines(page, project, shot, cues):
    """Seek the real GSAP composition timeline on each side of every caption boundary."""
    page.add_script_tag(path=str(project / "assets/gsap.min.js"))
    page.evaluate("""()=>{window.__timelines={};for(const s of document.querySelector('template').content.querySelectorAll('script')){
        const run=document.createElement('script');run.textContent='{'+s.textContent+'}';document.body.append(run);
    }}""")
    result = page.evaluate("""({shot,cues})=>{
        const tl=window.__timelines[shot], root=document.getElementById(shot);
        if(!tl || !root)return ['没有可回放的下划线时间轴'];
        const marks=[...root.querySelectorAll('[data-speech-underline]')];
        const samples=new Set(cues.flatMap(c=>[Math.max(0,c.on-.001),c.on,(c.on+c.off)/2,c.off]));
        for(const t of [...samples].sort((a,b)=>a-b)){
            tl.totalTime(t,false);
            const active=marks.filter(m=>getComputedStyle(m).textDecorationLine.includes('underline'));
            const expected=cues.filter(c=>c.on<=t && t<c.off);
            if(active.length!==expected.length || expected.some(c=>!active.some(m=>
                m.dataset.speechUnderline===c.slot && m.textContent===c.text)))return ['下划线与配音时间不符：'+t+' 秒'];
            if(active.some(m=>{const s=getComputedStyle(m);return !m.checkVisibility({visibilityProperty:true,opacityProperty:true})
                || s.backgroundColor!=='rgba(0, 0, 0, 0)' || s.backgroundImage!=='none'
                || parseFloat(s.textDecorationThickness)>parseFloat(s.fontSize)*.1 || parseFloat(s.textUnderlineOffset)<=0}))
                return ['强调不是位于清晰文字下方的细线：'+t+' 秒'];
        }
        return [];
    }""", {"shot":shot,"cues":cues})
    return [f"{shot} {msg}" for msg in result]


def visual_issues(project, timeline, mounts, locale, reviewed_rows=None):
    hant = locale.lower() in {"zh-hant", "zh-tw", "zh-hant-tw"}
    sources = {m["data-composition-id"]: m["data-composition-src"] for m in mounts
               if float(m["data-duration"]) > 0 and float(m["data-start"]) < timeline["duration"]
               and float(m["data-start"]) + float(m["data-duration"]) > 0}
    order = [s["shot"] for s in timeline["shots"] if s["shot"] not in PACKAGING]
    kinds, shown, issues = {}, set(), []
    by_shot = {r["shot"]: r for r in (reviewed_rows or [])}
    inventory = project.parent / "source-media"
    files = [f for f in inventory.rglob("*") if f.is_file() and f.suffix.lower() in IMAGE_TYPES
             and not any(re.search(r"(?:^|[-_. ])(?:backup|full|original)(?:$|[-_. ])", part, re.I)
                         for part in f.relative_to(inventory).parts)]
    def inspect_route(route):
        url = urlsplit(route.request.url)
        if url.scheme == "file" and not url.netloc and local_path(url.path).is_relative_to(project):
            route.continue_()
        else:
            route.abort()

    def local_path(urlpath):
        return Path(url2pathname(urlpath)).resolve()

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1920, "height": 1080}, reduced_motion="reduce")
        page.route("**/*", inspect_route)
        for shot in dict.fromkeys([*order, *(sources if hant or files else ())]):
            if shot not in sources:
                issues.append(f"时间线镜头未挂载：{shot}")
                continue
            path = (project / unquote(sources[shot])).resolve()
            if not path.is_relative_to(project) or not path.is_file():
                issues.append(f"{shot} 缺少镜头文件：{sources[shot]}")
                continue
            # Open a local document for file access; its template scripts are inert.
            page.goto(path.as_uri())
            page.evaluate("""([href,lang])=>{let b=document.createElement('base');b.href=href;
                document.head.prepend(b);document.documentElement.lang=lang}""", [project.as_uri() + "/", locale])
            data = page.evaluate(INSPECT, {"id": shot})
            kinds[shot] = data["kind"]
            shot_files = set()
            if shot in order and data["painted"] and by_shot.get(shot, {}).get("template") != "editorial-body":
                issues.append(f"{shot} 正文文字铺黄色底块：{', '.join(data['painted'][:3])}")
            for src in data["images"]:
                url = urlsplit(src)
                if url.scheme == "file" and not url.netloc:
                    img = local_path(url.path)
                    if img.is_relative_to(project) and img.is_file():
                        shown.add(img)
                        shot_files.add(img)
            if shot in by_shot:
                row = by_shot[shot]
                for name in row["media"]:
                    source = (inventory / name).resolve()
                    if not source.is_relative_to(inventory.resolve()) or not source.is_file() or not any(
                            checksum(img) == checksum(source) for img in shot_files):
                        issues.append(f"{shot} 分镜指定素材未在本镜头显示：{name}")
                if row["underlines"]:
                    issues.extend(sample_underlines(page, project, shot, row["underlines"]))
            if hant:
                issues.extend(copy_errors(shot, data["text"]))
        browser.close()
    if reviewed_rows is None:
        issues[:0] = check_mix([(s, kinds.get(s, "other")) for s in order])
    used = {checksum(p) for p in shown}
    unused = [f.relative_to(inventory).as_posix() for f in files if checksum(f) not in used]
    if unused:
        issues.append(f"素材未上屏：{', '.join(sorted(unused))}")
    if hant:
        voice = project.parent / "voice-zh-Hant/episode.json"
        if voice.is_file():
            captions = json.loads(voice.read_text(encoding="utf-8-sig"))["caption_display"]
        elif by_shot and all(r["template"] == "editorial-body" for r in by_shot.values()):
            captions = []  # The shared clock's emitted captions are verified below.
        else:
            raise FileNotFoundError(voice)
        for label, texts in (("episode 字幕", captions), ("timeline 字幕", [c["text"] for c in timeline["captions"]])):
            for n, text in enumerate(texts, 1):
                issues.extend(copy_errors(f"{label} {n}", text))
    return issues
