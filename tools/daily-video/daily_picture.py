"""Editorial body scene generator (2026-12-20 redesign).

Owner rules:
- Packaging (opening / summary / tapes / outro, terminal shell, mastheads) is
  fixed program material. The editor designs only body shots.
- Shot priority: demonstration video > evidence image > text+image layout >
  causal demonstration animation.
- Layout is expressed in DOM/CSS/GSAP structure only. No runtime pixel
  measuring or rewriting.
- On-screen text comes from signed screen-captions rows, verbatim.

Scene kinds (shot["kind"] in pictures.json, default "crop"):
  crop   - full-stage evidence image with explicit framing window.
  split  - text column beside an evidence image card (small/tall screenshots).
  text   - full-width typography layout, for shots without visual evidence.
  video  - demonstration video in a player card (source must be an mp4/webm).
  scene  - hand-authored causal animation composition (HTML file), validated
           structurally and mounted verbatim.

Every composition is a <template> whose root carries data-composition-id,
data-duration and 1920x1080 stage, plus a script registering
window.__timelines[shot_id] as a paused gsap.timeline. The render pipeline
seeks that timeline frame-exactly.
"""
import re
from html import escape
from pathlib import Path

from PIL import Image

# Editorial palette, continuous with the 12-08+ design language.
INK = "#172526"
PAPER = "#fff9ee"
STAGE_BG = "#faf7ef"
ACCENTS = ["#94c9ff", "#84dcca", "#ffd24b", "#95e2bd", "#ffc28e"]

VIDEO_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v"}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".avif", ".gif", ".bmp", ".svg"}

KINDS = {"crop", "split", "text", "video", "scene"}


def accent(shot):
    return ACCENTS[int(shot.get("para", 0)) % len(ACCENTS)]


def _open(sid, duration):
    return (f'<template><div id="{sid}" data-composition-id="{sid}" data-start="0" '
            f'data-duration="{duration}" data-width="1920" data-height="1080">')


def _stage(sid):
    return ('<div style="position:absolute;top:142px;left:92px;width:1736px;height:784px;'
            f'overflow:hidden;font-family:Daily,Microsoft YaHei,sans-serif;background:{STAGE_BG}">')


def _close(sid, js):
    return (f'</div><script>(()=>{{const tl=window.__timelines["{sid}"]=gsap.timeline({{paused:true}});'
            f'{js}}})();</script></template>')


def _focus_markup(shot, color):
    """Detail text with the focus phrase bolded in the shot accent color."""
    detail = shot.get("fields", {}).get("detail", "")
    left, right = shot.get("span") or (0, 0)
    if detail and right > left:
        return (escape(detail[:left]) + f'<b data-focus="1" style="color:{color}">' +
                escape(detail[left:right]) + '</b>' + escape(detail[right:]))
    return escape(detail)


def _progress(shot, color):
    step, count = int(shot.get("step", 0)), max(int(shot.get("count", 1)), 1)
    width = round(100 * (step + 1) / count, 2)
    return (f'<div id="{shot["id"]}-prog" style="height:14px;width:{width}%;'
            f'background:{color};border-radius:7px"></div>')


def _est_em(text):
    """估算文本宽度的 em 数：CJK/全角按 1em，ASCII 与半角按 0.55em。"""
    import unicodedata as _ud
    total = 0.0
    for ch in text:
        total += 1.0 if _ud.east_asian_width(ch) in ("W", "F") else 0.55
    return total


def _fit_sizes(shot, width_px, pad, detail_base, focus_base):
    """确定性字号烘焙：按文本量估算行数，确保焦点+逐字细节完整落在面板内。
    输入侧计算、生成期定值——不做运行期量测改写（版式法则）。"""
    detail = shot.get("fields", {}).get("detail", "") or ""
    focus = shot.get("focus") or ""
    content_w = max(width_px - pad - 48, 200)
    avail_h = 784 - pad * 2 - 64  # 扣除 kicker 胶囊与进度条的固定占位
    focus_size = focus_base
    for _ in range(30):
        focus_lines = max(1, -(-int(_est_em(focus) * focus_size) // content_w)) if focus else 0
        focus_h = focus_lines * focus_size * 1.2 + (34 if focus else 0)
        detail_h_avail = avail_h - focus_h - 54  # detail 上间距与分隔线
        best = detail_base
        for _ in range(40):
            # 行数按 em 总量/每行 em 容量估算，每行 em 容量 = content_w/best
            cap = content_w / best
            lines = max(1, -(-int(_est_em(detail)) // int(cap))) if detail else 0
            if lines * best * 1.32 <= detail_h_avail or best <= 26:
                break
            best -= 2
        if focus_lines <= 2 or focus_size <= 40:
            return focus_size, best
        focus_size -= 6
    return focus_size, best


def _text_column(shot, color, width_px, pad=54, detail_size=46, focus_size=64):
    """Shared text column: kicker chip, focus phrase, verbatim detail, progress."""
    sid = shot["id"]
    focus_size, detail_size = _fit_sizes(shot, width_px, pad, detail_size, focus_size)
    key = escape(shot.get("captions_key") or "")
    focus = escape(shot.get("focus") or "")
    body = _focus_markup(shot, color)
    kicker = (f'<div data-kicker="1" style="display:inline-block;padding:7px 20px;border-radius:999px;background:{INK};'
              f'color:{PAPER};font-size:30px;font-weight:800;letter-spacing:.04em">{key}</div>') if key else ""
    focus_html = (f'<div style="margin-top:34px;font-size:{focus_size}px;font-weight:900;line-height:1.2;'
                  f'color:{INK};overflow-wrap:anywhere">{focus}</div>') if focus else ""
    detail_html = (f'<div style="margin-top:26px;padding-top:24px;border-top:4px solid {color};'
                   f'font-size:{detail_size}px;font-weight:660;line-height:1.32;color:{INK};'
                   f'overflow-wrap:anywhere" data-detail="1">{body}</div>') if body else ""
    return (f'<div id="{sid}-panel" style="position:absolute;left:0;top:0;width:{width_px}px;height:100%;'
            f'box-sizing:border-box;padding:{pad}px 48px {pad}px {pad}px;display:flex;flex-direction:column">'
            f'{kicker}{focus_html}{detail_html}'
            f'<div style="margin-top:auto">{_progress(shot, color)}</div></div>')


def _image_card(shot, asset, left_px, width_px, fit, position, color):
    sid = shot["id"]
    radius = 20
    shadow = "0 18px 50px rgba(23,37,38,.16)"
    border = "border:1px solid rgba(23,37,38,.12);"
    return (f'<div id="{sid}-card" style="position:absolute;left:{left_px}px;top:50%;'
            f'transform:translateY(-50%);width:{width_px}px;max-height:716px;height:716px;'
            f'border-radius:{radius}px;overflow:hidden;background:#ffffff;{border}'
            f'box-shadow:{shadow}">'
            f'<img id="{sid}-img" src="{asset}" style="width:100%;height:100%;object-fit:{fit};'
            f'object-position:{position};display:block"></div>')


def scene_crop(shot, asset):
    """Full-stage evidence image with explicit framing window (existing behavior)."""
    sid, duration = shot["id"], shot["duration"]
    with Image.open(shot["media"]) as im:
        iw, ih = im.size
    x, y, zoom = shot["crop"]
    width = 1736 / zoom
    height = width * ih / iw

    def offset(size, box, center):
        if size <= box:
            return (box - size) / 2
        return min(0, max(box - size, box / 2 - center * size))

    art = (f'<img id="{sid}-img" src="{asset}" style="position:absolute;width:{width}px;'
           f'height:{height}px;left:{offset(width, 1736, x)}px;top:{offset(height, 784, y)}px">')
    js = f'tl.to("#{sid}-img",{{scale:1.024,duration:{duration},ease:"sine.inOut"}});'
    return _open(sid, duration) + _stage(sid) + art + _close(sid, js)


def scene_split(shot, asset):
    """Text column + evidence image card. For small or tall screenshots that
    cannot carry a full-stage crop."""
    sid, duration = shot["id"], shot["duration"]
    color = accent(shot)
    params = shot.get("layout") or {}
    side = params.get("side", "right")
    ratio = float(params.get("ratio", 0.44))
    if not 0.30 <= ratio <= 0.62:
        raise ValueError(f"{sid}: split ratio {ratio} 超出 0.30-0.62")
    fit = params.get("fit", "cover")
    if fit not in ("cover", "contain"):
        raise ValueError(f"{sid}: split fit 只能是 cover/contain")
    pos = params.get("pos", "50% 50%")
    stage_w = 1736
    img_w = round(stage_w * ratio)
    text_w = stage_w - img_w - 44
    if side == "right":
        text_col = _text_column(shot, color, text_w)
        card = _image_card(shot, asset, text_w + 44, img_w, fit, pos, color)
    else:
        text_col = _text_column(shot, color, text_w).replace("left:0;", f"left:{img_w + 44}px;")
        card = _image_card(shot, asset, 0, img_w, fit, pos, color)
    js = (f'tl.from("#{sid}-panel",{{y:24,duration:.5,ease:"power2.out"}},0);'
          f'tl.from("#{sid}-card",{{y:18,duration:.5,ease:"power2.out"}},.12);'
          f'tl.fromTo("#{sid}-img",{{scale:1}},{{scale:1.03,duration:{duration},ease:"sine.inOut",transformOrigin:"50% 50%"}},0);')
    return _open(sid, duration) + _stage(sid) + text_col + card + _close(sid, js)


def scene_text(shot):
    """Full-width typography layout for shots without visual evidence."""
    sid, duration = shot["id"], shot["duration"]
    color = accent(shot)
    col = _text_column(shot, color, 1736, pad=64, detail_size=52, focus_size=72)
    js = f'tl.from("#{sid}-panel",{{y:24,duration:.5,ease:"power2.out"}},0);'
    return _open(sid, duration) + _stage(sid) + col + _close(sid, js)


def scene_video(shot, asset):
    """Demonstration video in a centered player card. The hyperframes render
    pipeline injects frame-exact video frames; the element must not be scaled
    or rotated itself, so all decoration lives on the wrapper card."""
    sid, duration = shot["id"], shot["duration"]
    params = shot.get("layout") or {}
    media_start = float(shot.get("media_start", 0) or 0)
    rate = float(shot.get("rate", 1) or 1)
    fit = params.get("fit", "contain")
    card_w = round(min(1500, 784 * 16 / 9 * 0.98))
    card_h = round(card_w * 9 / 16)
    if card_h > 720:
        card_h = 720
        card_w = round(card_h * 16 / 9)
    left = round((1736 - card_w) / 2)
    top = round((784 - card_h) / 2)
    shadow = "0 20px 56px rgba(23,37,38,.20)"
    art = (f'<div id="{sid}-card" style="position:absolute;left:{left}px;top:{top}px;width:{card_w}px;'
           f'height:{card_h}px;border-radius:18px;overflow:hidden;background:#0d1516;box-shadow:{shadow}">'
           f'<video id="{sid}-vid" src="{asset}" data-start="0" data-duration="{duration:.6f}" '
           f'data-media-start="{media_start:.3f}" data-playback-rate="{rate:g}" muted playsinline '
           f'preload="auto" data-has-audio="false" '
           f'style="position:absolute;left:0;top:0;width:100%;height:100%;object-fit:{fit}"></video></div>')
    js = (f'tl.from("#{sid}-card",{{y:20,duration:.5,ease:"power2.out"}},0);')
    return _open(sid, duration) + _stage(sid) + art + _close(sid, js)


# ---------- hand-authored scene validation ----------

_EXTERNAL_URL = re.compile(r"(?:src|href)\s*=\s*[\"'](?:https?:)?//|url\(\s*[\"']?(?:https?:)?//", re.I)
_FORBIDDEN = re.compile(r"<\s*(iframe|object|embed|link)\b|@import|fetch\(|XMLHttpRequest|import\(", re.I)


def validate_scene_html(src, sid):
    """Structural validation for hand-authored causal animation scenes.
    Returns a list of problems (empty = pass)."""
    problems = []
    if src.count("<template") != 1 or src.count("</template>") != 1:
        problems.append(f"{sid}: 场景文件必须恰好一个 <template>")
    root = re.search(r'data-composition-id\s*=\s*"([^"]+)"', src)
    if not root:
        problems.append(f"{sid}: 缺少 data-composition-id 根节点")
    elif root.group(1) != sid:
        problems.append(f"{sid}: data-composition-id 必须等于镜号 {root.group(1)!r}")
    if 'data-width="1920"' not in src or 'data-height="1080"' not in src:
        problems.append(f"{sid}: 场景必须声明 1920x1080")
    if not re.search(r'data-duration\s*=\s*"[0-9.]+"', src):
        problems.append(f"{sid}: 缺少 data-duration")
    if f'window.__timelines["{sid}"]' not in src and f"window.__timelines['{sid}']" not in src:
        problems.append(f"{sid}: 必须注册 window.__timelines 时间轴")
    if "gsap" not in src:
        problems.append(f"{sid}: 场景必须使用 gsap 表达运动")
    if _EXTERNAL_URL.search(src):
        problems.append(f"{sid}: 禁止外部网络引用")
    if _FORBIDDEN.search(src):
        problems.append(f"{sid}: 禁止 iframe/object/embed/link/@import/动态网络请求")
    if re.search(r"宽\s*[xX×]\s*高|\{\{[^}]+\}\}", src):
        problems.append(f"{sid}: 含占位残留")
    return problems


def scene_passthrough(shot, html_src, asset_map):
    """Mount a validated hand-authored scene: rewrite asset references to the
    copied project assets and normalize data-duration to the shot clock."""
    sid, duration = shot["id"], shot["duration"]
    src = html_src
    for original, project_rel in asset_map.items():
        src = src.replace(original, project_rel)
    src = re.sub(r'data-duration\s*=\s*"[0-9.]+"', f'data-duration="{duration}"', src, count=1)
    if not src.lstrip().startswith("<template"):
        raise ValueError(f"{sid}: 场景文件必须以 <template> 开始")
    return src


def scene(shot, asset):
    """Assemble one editorial body composition. `asset` is the project-relative
    path of the shot media copy (or None for text-only shots)."""
    kind = shot.get("kind") or "crop"
    if kind == "crop":
        return scene_crop(shot, asset)
    if kind == "split":
        return scene_split(shot, asset)
    if kind == "text":
        return scene_text(shot)
    if kind == "video":
        return scene_video(shot, asset)
    raise ValueError(f"{shot['id']}: unknown scene kind {kind!r} (scene passthrough handled by assembler)")
