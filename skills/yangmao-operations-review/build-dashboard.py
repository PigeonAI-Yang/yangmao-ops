"""Build the local daily review archive from dated reports and their measured metrics."""
import json
import os
import re
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from markdown_it import MarkdownIt

HERE = Path(__file__).resolve().parent
OPS = HERE.parents[1] / "docs" / "operations"
DASHBOARD = OPS / "review-dashboard"
METRICS = ("visits", "zhBlog", "enBlog", "impressions", "clicks")


def local_href(path, output):
    return Path(os.path.relpath(path, output)).as_posix()


def review_actions(tokens):
    actions = []
    is_action_table = False
    row = None
    for token in tokens:
        if token.type == "table_open":
            is_action_table = False
        elif token.type == "tr_open":
            row = []
        elif token.type == "inline" and row is not None:
            row.append("".join(child.content for child in token.children or []))
        elif token.type == "tr_close":
            if row and "负责人" in row[0]:
                is_action_table = True
            elif is_action_table and len(row) >= 2:
                actions.append({"owner": row[0], "task": row[1]})
            row = None
    return actions


def entry(report, output):
    date_dir = report.parent
    text = report.read_text(encoding="utf-8-sig")
    md = MarkdownIt("commonmark", {"html": False}).enable("table")
    tokens = md.parse(text)
    for token in tokens:
        for child in token.children or []:
            if child.type == "link_open":
                href = child.attrGet("href")
                if href and not urlsplit(href).scheme and not href.startswith(("#", "//")):
                    child.attrSet("href", local_href(date_dir, output) + "/" + href)
            elif child.type == "image":
                child.type = "text"
                child.content = child.content or "配图"
    html = md.renderer.render(tokens, md.options, {})
    summary = next((tokens[i + 1].content for i, t in enumerate(tokens)
                    if t.type == "paragraph_open"), "")
    metrics_file = date_dir / "review-metrics.json"
    fields = json.loads(metrics_file.read_text(encoding="utf-8-sig")) if metrics_file.exists() else {}
    sources = [{"label": evidence["label"], "href": local_href(date_dir / evidence["path"], output)}
               for evidence in fields.get("sources", [])]
    return {"date": date_dir.name, "summary": summary, "html": html,
            "source": local_href(report, output), "sources": sources,
            "actions": review_actions(tokens), "traffic": fields.get("traffic", {}),
            "collection": fields.get("collection", {}),
            "metrics": {key: fields.get("metrics", {}).get(key) for key in METRICS},
            "bingSearch": fields.get("bingSearch", {}),
            "gscWindow": fields.get("gscWindow", ""), "video": fields.get("video", [])}


def build():
    reviews = sorted(p for p in (OPS / "runs").glob("*/daily-review.md")
                     if re.fullmatch(r"\d{4}-\d{2}-\d{2}", p.parent.name))
    days = [entry(path, DASHBOARD) for path in reviews]
    template = (HERE / "dashboard-template.html").read_text(encoding="utf-8-sig")
    marker = "__REVIEW_DATA__"
    if template.count(marker) != 1:
        raise ValueError("The template needs one review-data marker")
    snapshots = [json.loads(path.read_text(encoding="utf-8")) for path in
                 sorted((OPS / "runs").glob("*/entry-channels.json"))]
    x_views = {path.parent.name: json.loads(path.read_text(encoding="utf-8-sig"))
               for path in sorted((OPS / "runs").glob("*/x-post-views.json"))}
    video_reports = {path.parent.name: json.loads(path.read_text(encoding="utf-8-sig"))
                     for path in sorted((OPS / "runs").glob("*/x-video-analytics.json"))}
    payload = json.dumps({"items": days, "channels": snapshots, "xViews": x_views,
                          "videoReports": video_reports}, ensure_ascii=False,
                         separators=(",", ":")).replace("<", "\\u003c")
    DASHBOARD.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DASHBOARD,
                                     suffix=".tmp", delete=False) as temp:
        temp.write(template.replace(marker, payload))
    os.replace(temp.name, DASHBOARD / "index.html")
    print(f"{len(days)} daily reviews -> {DASHBOARD / 'index.html'}")


if __name__ == "__main__":
    build()
