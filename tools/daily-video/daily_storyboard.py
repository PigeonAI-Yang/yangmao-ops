"""Bind reviewed body shots to registered slot layouts and the actual caption clock."""
import hashlib
import json
from collections import Counter
from itertools import groupby
from pathlib import Path

from bs4 import BeautifulSoup, Tag

from daily_visual_check import PACKAGING

TEMPLATES = Path(__file__).resolve().parent / "video/templates"
APPROVAL = "storyboard-approval.json"
MAX_STATIC_SECONDS = 4.5
VIDEO_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v"}


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def need(ok, message):
    if not ok:
        raise ValueError(message)


def check_editorial_progress(rows):
    """Count what is shown, not how often the timeline changes composition IDs."""
    previous_key = None
    previous_end = run_start = 0.0
    first_shot = ""
    hashes = {}
    for row in rows:
        source = row.get("source")
        if source:
            path = Path(source).resolve()
            if path not in hashes:
                hashes[path] = sha256(path)
            kind = "footage" if path.suffix.lower() in VIDEO_EXTENSIONS else "still"
            key = (kind, hashes[path])
        else:
            key = ("animation", " ".join(row["content"].split()).casefold())
        if key != previous_key or abs(row["start"] - previous_end) > 0.000002:
            run_start, first_shot = row["start"], row["shot"]
        span = row["end"] - run_start
        if row.get("closing_sentence"):
            need(key[0] == "still" and first_shot == row["shot"],
                 f"{row['shot']}: each closing sentence needs its own screenshot")
        elif key[0] == "footage":
            need(first_shot == row["shot"],
                 f"{first_shot} → {row['shot']}: repeated footage; use one continuous shot or separate clips")
        else:
            need(span <= MAX_STATIC_SECONDS + 0.000002,
                 f"{first_shot} → {row['shot']}: same {key[0]} held {span:.2f}s "
                 f"({run_start:.2f}–{row['end']:.2f}); limit {MAX_STATIC_SECONDS}s. "
                 "Show the next relevant step, source detail or animation state.")
        previous_key, previous_end = key, row["end"]


def board(t):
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
                        "media": [], "focus": r["content"], "underlines": []})
        check_editorial_progress(out)
        for r in out:
            evidence = r.get("visual_evidence")
            need(isinstance(evidence, str) and evidence.strip(),
                 f"{r['shot']}: specify visual_evidence: what detail or action is visible at this narration cue?")
        return out
    raise ValueError("Missing editorial board")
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
            doc = BeautifulSoup(path.read_text(encoding="utf-8"), "html.parser")
            node = doc.find(attrs={"data-composition-id": sid})
            need(node is not None and abs(float(node["data-duration"]) - (row["end"] - row["start"])) < .000002,
                 f"{sid}: editorial composition duration differs")
            media = node.select("img, video")
            if row.get("source"):
                need(len(media) == 1 and not node.get_text(strip=True, types=None), f"{sid}: expected pure footage or image")
                source = Path(row["source"])
                expected_tag = "video" if source.suffix.lower() in VIDEO_EXTENSIONS else "img"
                need(media[0].name == expected_tag, f"{sid}: expected actual {expected_tag} element")
                actual = (project / media[0]["src"]).resolve()
                need(actual.is_relative_to(project / "assets" / "body") and actual.is_file()
                     and sha256(actual) == sha256(source),
                     f"{sid}: mounted media does not match its source")
            else:
                need(not media and node.get_text(strip=True, types=None) and doc.script
                     and "gsap.timeline" in (doc.script.string or ""),
                     f"{sid}: no original animated scene")
            continue
        raise ValueError("Unexpected shot template")
