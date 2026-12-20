"""Structural validation of body shots against the actual caption clock."""
import hashlib
import re
import json
from pathlib import Path

from bs4 import BeautifulSoup, Tag

from daily_visual_check import PACKAGING

TEMPLATES = Path(__file__).resolve().parents[2] / "video/templates"
APPROVAL = "storyboard-approval.json"
VIDEO_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v"}


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def need(ok, message):
    if not ok:
        raise ValueError(message)


def _freeze_window(value):
    if isinstance(value, dict):
        return tuple(sorted((str(k), _freeze_window(v)) for k, v in value.items()))
    if isinstance(value, (list, tuple)):
        return tuple(_freeze_window(v) for v in value)
    if isinstance(value, float):
        return round(value, 6)
    return value


def board(t):
    known = {x["template"] for x in read(TEMPLATES / "slots/index.json")}
    rows = [r for r in t["shots"] if r["shot"] not in PACKAGING | {"body-chrome"}]
    need(len({r["shot"] for r in rows}) == len(rows) and
         all(a["start"] <= b["start"] for a,b in zip(rows,rows[1:])), "正文镜头编号不得重复，分镜必须按播放顺序登记")
    if rows and all(r["template"] == "editorial-body" for r in rows):
        out = []
        for r in rows:
            sid = r["shot"]
            need(r.get("content") and sid.isascii() and sid.replace("-", "").isalnum(),
                 f"{sid}: missing editorial focus or invalid shot ID")
            source = r.get("source", "")
            need(not source or Path(source).is_file(), f"{sid}: missing source {source}")
            need(r["end"] > r["start"], f"{sid}: editorial shot has no positive duration")
            spoken = " ".join(c["text"] for c in t["captions"] if c["start"] < r["end"] and c["end"] > r["start"])
            need(spoken, f"{sid}: no aligned narration at the shot")
            out.append({**r, "composition": sid + ".html", "spoken": spoken,
                        "media": [], "focus": r["content"]})
        for r in out:
            evidence = r.get("visual_evidence")
            need(isinstance(evidence, str) and evidence.strip(),
                 f"{r['shot']}: specify visual_evidence: what detail or action is visible at this narration cue?")
        return out
    invalid = sorted({r["template"] for r in rows} - {"editorial-body"})
    need(not invalid, f"正文只支持 editorial-body 模板，拒绝：{chr(44).join(invalid)}")
    need(bool(rows), "正文分镜为空")
    return rows


def sha256(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").digest()


def board_hash(rows):
    return hashlib.sha256(json.dumps(rows, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def approved(project, rows):
    path = project / APPROVAL
    need(path.exists(), "全片渲染前需先审分镜表，缺少 storyboard-approval.json")
    rec = read(path)
    need(rec.get("approval_reference", "").strip() and rec.get("sha256") == board_hash(rows),
         "分镜表与放行记录不符；请审阅改动后的分镜")


def shape(node):
    return (node.name, tuple(sorted(node.get("class", []))), node.get("data-var-text"), node.get("data-var-src"),
            tuple(shape(c) for c in node.children if isinstance(c, Tag) and c.name not in {"script", "style"}))


def verify_mounts(project, rows, mounts):
    by_id = {m["data-composition-id"]: m for m in mounts}
    for row in rows:
        sid = row["shot"]
        m = by_id.get(sid)
        need(m and abs(float(m["data-start"])-row["start"]) < .000002 and
             abs(float(m["data-duration"])-(row["end"]-row["start"])) < .000002, f"{sid} 挂载与分镜时间不符")
        if row["template"] == "editorial-body":
            path = (project / m["data-composition-src"]).resolve()
            need(path == project / "compositions" / row["composition"] and path.is_file(),
                 f"{sid}: invalid editorial composition path")
            # <template> 在 html.parser 下内容被当作不透明片段，get_text() 读不到
            # 节点内可见文字（bs4 4.13 行为）。包装 <template> 只是运输容器，
            # 校验语义针对正文 DOM，这里剥壳再解析。
            comp_src = re.sub(r"</?template\s*>", "", path.read_text(encoding="utf-8"))
            doc = BeautifulSoup(comp_src, "html.parser")
            node = doc.find(attrs={"data-composition-id": sid})
            need(node is not None and abs(float(node["data-duration"]) - (row["end"] - row["start"])) < .000002,
                 f"{sid}: editorial composition duration differs")
            kind = row.get("kind", "crop")
            media = node.select("img, video")
            scripts = doc.find_all("script")
            timeline_js = any("gsap.timeline" in (sc.string or sc.get_text() or "") for sc in scripts)
            if kind == "scene":
                # Hand-authored causal animation: the composition itself is the
                # evidence. Validate the timeline registration and that every
                # referenced media file lives inside the project body assets.
                need(timeline_js, f"{sid}: scene 缺少 gsap 时间轴注册")
                need(node.get_text(strip=True) or media, f"{sid}: scene 为空场景")
                for el in media:
                    rel = el.get("src", "")
                    actual = (project / rel).resolve()
                    need(actual.is_relative_to(project / "assets" / "body") and actual.is_file(),
                         f"{sid}: scene 引用了工程外素材 {rel}")
            elif row.get("source"):
                source = Path(row["source"])
                is_video = source.suffix.lower() in VIDEO_EXTENSIONS
                expected_tag = "video" if (kind == "video" or is_video) else "img"
                need(len(media) == 1, f"{sid}: {kind} 应恰好一个媒体元素，实际 {len(media)}")
                need(media[0].name == expected_tag, f"{sid}: expected actual {expected_tag} element")
                actual = (project / media[0]["src"]).resolve()
                need(actual.is_relative_to(project / "assets" / "body") and actual.is_file()
                     and sha256(actual) == sha256(source),
                     f"{sid}: mounted media does not match its source")
                if kind == "crop":
                    need(not node.get_text(strip=True), f"{sid}: crop 应纯画面无文字")
                if kind == "video":
                    need(media[0].get("data-has-audio") == "false" and media[0].has_attr("muted"),
                         f"{sid}: 演示视频必须静音且不进音轨")
            else:
                need(not media and node.get_text(strip=True) and timeline_js,
                     f"{sid}: no original animated scene")
            continue
        raise ValueError(f"{sid}: 非 editorial-body 模板已废除（注册模板体系删除）")
