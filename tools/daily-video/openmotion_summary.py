"""Build the native OpenMotion timeline for an ordered list of 1–6 headlines."""

import argparse
import html
import json
from pathlib import Path
import re
import shutil


TEMPLATE = Path(__file__).resolve().parents[2] / "video/templates/openmotion-projects/miejiang-summary"
TEMPLATE_ID = "yangmao-daily-miejiang-summary-v1"
THREE_ENTRY_DURATION = 10.60
ADDITIONAL_ENTRY_DURATION = 2.60
SUMMARY_START = 1.70
WIPE_CUT = 1.40
WIPE_DURATION = 3.30
BEATS = re.compile(r"(?m)^  const beats = (\[[^\n]+\]);$")
LAUNCH = re.compile(r"(?m)^  const launch = (\[[^\n]+\]);$")
VARIABLES = re.compile(r"data-composition-variables='([^']+)'")


def replace_one(source, pattern, replacement):
    result, count = re.subn(pattern, replacement, source)
    if count != 1:
        raise ValueError(f"Unexpected template markup in {pattern!r}")
    return result


def set_attr(source, element, attribute, value):
    pattern = rf'(<[a-z][\w-]*\b[^>]*\bid="{re.escape(element)}"[^>]*?\s{attribute}=")[^"]*(")'
    return replace_one(source, pattern, lambda match: match[1] + str(value) + match[2])


def set_text(source, element, text):
    pattern = rf'(<[a-z][\w-]*\b[^>]*\bid="{re.escape(element)}"[^>]*>)[^<]*(</[\w-]+>)'
    return replace_one(source, pattern, lambda match: match[1] + html.escape(text) + match[2])


def read_entries(raw):
    if not isinstance(raw, list):
        raise ValueError("摘要输入需要一个 JSON 数组。")
    entries = []
    for position, item in enumerate(raw, 1):
        if isinstance(item, str):
            item = {"title": item}
        if not isinstance(item, dict) or set(item) - {"title", "label", "detail", "tab"}:
            raise ValueError(f"第 {position} 条须提供标题，可附栏目和补充说明。")
        if any(not isinstance(value, str) for value in item.values()):
            raise ValueError(f"第 {position} 条的摘要字段须为文字。")
        item = {key: value.strip() for key, value in item.items()}
        if not any(item.values()):
            continue
        if not item.get("title"):
            raise ValueError(f"第 {position} 条填写了栏目或说明，请补上标题。")
        entries.append({"title": item["title"], "label": item.get("label") or "要点",
                        "detail": item.get("detail", ""), "tab": item.get("tab", "")})
    if not 1 <= len(entries) <= 6:
        raise ValueError(f"《咩酱翻头条》支持 1～6 条有效摘要，当前为 {len(entries)} 条。")
    return entries


def build_files(entries, template=TEMPLATE):
    count = len(entries)
    duration = THREE_ENTRY_DURATION + ADDITIONAL_ENTRY_DURATION * (count - 3)
    cut = SUMMARY_START + duration
    transition = cut - WIPE_CUT
    total = transition + WIPE_DURATION
    summary = (template / "compositions/summary.html").read_text(encoding="utf-8")
    beats = json.loads(BEATS.search(summary)[1])
    launches = json.loads(LAUNCH.search(summary)[1])
    variables = json.loads(html.unescape(VARIABLES.search(summary)[1]))

    for beat in beats[count:]:
        story = beat["id"]
        summary = replace_one(summary, rf'(?s)<article id="sheet-{story}"[^>]*>.*?</article>', "")
        summary = replace_one(summary, rf'<div id="tab-{story}"[^>]*>[^<]*(?:<span[^>]*>[^<]*</span>){{2}}</div>', "")
        summary = replace_one(summary, rf'<img id="pose-{beat["pose"]}"[^>]*>', "")

    defaults = {}
    for beat, entry in zip(beats, entries):
        story = beat["id"]
        for field, element in (("title", "headline"), ("label", "label"), ("detail", "detail")):
            defaults[f"{story}-{field}"] = entry[field]
            summary = set_text(summary, f"{element}-{story}", entry[field])
        summary = set_text(summary, f"tab-word-{story}", entry["tab"] or entry["label"])
        summary = set_attr(summary, f"sheet-{story}", "aria-label", html.escape(entry["label"], quote=True))
    variables = [dict(var, default=defaults[var["id"]]) for var in variables if var["id"] in defaults]
    serialized = html.escape(json.dumps(variables, ensure_ascii=False), quote=False).replace("'", "&#39;")
    summary = replace_one(summary, VARIABLES, lambda _: f"data-composition-variables='{serialized}'")
    summary = replace_one(summary, BEATS, lambda _: "  const beats = " + json.dumps(beats[:count]) + ";")
    summary = replace_one(summary, LAUNCH, lambda _: "  const launch = " + json.dumps(launches[:count]) + ";")
    summary = set_attr(summary, "summary-stage", "data-duration", f"{duration:.2f}")
    index_style = "index-compact" if count >= 5 else "index-expanded" if count == 4 else "index-standard"
    summary = set_attr(summary, "story-index", "class", index_style)
    summary = set_attr(summary, "story-index", "style", f"--story-count:{count}")
    summary = replace_one(summary, r"\bconst duration = [\d.]+;", f"const duration = {duration:.2f};")
    summary = replace_one(summary, r'"stroke-dashoffset":\d+(?=\},duration)',
                          f'"stroke-dashoffset":{round(288 / 10.6 * duration)}')

    index = (template / "index.html").read_text(encoding="utf-8")
    for element, attribute, seconds in (
        ("summary-film", "data-duration", total),
        ("timeline-summary", "data-duration", duration),
        ("timeline-body", "data-start", cut),
        ("timeline-exit", "data-start", transition),
    ):
        index = set_attr(index, element, attribute, f"{seconds:.2f}")
    index = set_attr(index, "timeline-summary", "data-timeline-label", f"咩酱翻头条 · {count} 条摘要")
    index = replace_one(index, r"<title>[^<]+</title>", f"<title>羊毛团日报｜咩酱翻头条 · {count} 条摘要</title>")

    body = (template / "compositions/body-preview.html").read_text(encoding="utf-8")
    for element, field in (("body-title", "title"), ("body-category", "label"), ("body-detail", "detail")):
        body = set_text(body, element, entries[0][field])
    wipe = (template / "compositions/summary-to-body.html").read_text(encoding="utf-8")
    wipe = set_text(wipe, "summary-to-body-back-title", entries[0]["label"])
    return {
        "index.html": index,
        "compositions/summary.html": summary,
        "compositions/body-preview.html": body,
        "compositions/summary-to-body.html": wipe,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("entries", type=Path, help="UTF-8 JSON array of headlines")
    parser.add_argument("--output", type=Path, help="Create a new independent project folder")
    args = parser.parse_args()
    try:
        entries = read_entries(json.loads(args.entries.read_text(encoding="utf-8-sig")))
        files = build_files(entries)
        if args.output is None:
            print(json.dumps([{"path": path, "content": content} for path, content in files.items()]))
        else:
            if args.output.resolve().is_relative_to(TEMPLATE.resolve()):
                raise ValueError("摘要工程输出须在母版目录之外。")
            shutil.copytree(TEMPLATE, args.output)
            for relative, content in files.items():
                (args.output / relative).write_text(content, encoding="utf-8", newline="\n")
            print(f"{len(entries)} entries: {args.output.resolve()}")
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
