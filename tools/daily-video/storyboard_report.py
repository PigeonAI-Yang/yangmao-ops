"""Render an OpenMotion episode timeline.json as a human-readable storyboard.

The build step already derives every shot boundary from measured audio
timestamps (synthesis + GPU Whisper alignment + NarrationClock remap); this
tool materializes that data as a reviewable storyboard so the timing can be
approved before any rendering happens. Reading it takes a minute; catching a
bad timestamp here costs seconds instead of a 30-minute full render.

Usage:
    python tools/daily-video/storyboard_report.py <project> [--out storyboard.md]
"""
import argparse
import json
import sys
from pathlib import Path


def fmt(sec):
    m, s = divmod(sec, 60)
    return f"{int(m)}:{s:05.2f}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    project = Path(args.project)
    data = json.loads((project / "timeline.json").read_text(encoding="utf-8"))

    lines = []
    lines.append(f"# 分镜表 · {project.name}")
    lines.append("")
    lines.append(f"- 依据：{data.get('revision', '?')} · 签发哈希 {data.get('approved_sha256', '?')[:12]}")
    lines.append(f"- 总时长：{fmt(data['duration'])}（{data['duration']:.2f}s）")
    lines.append(f"- 对齐匹配率：{data.get('alignment_match', 0):.3f}")
    lines.append(f"- 镜头数：{len(data['shots'])}")
    lines.append("")
    wins = data.get("insert_windows", {})
    if wins:
        lines.append("## 转场窗口（口播暂停段）")
        lines.append("")
        for name, start in sorted(wins.items(), key=lambda kv: kv[1]):
            lines.append(f"- {name}：{fmt(start)} 起")
        lines.append("")
    lines.append("## 镜头表")
    lines.append("")
    lines.append("| # | 开始 | 结束 | 时长 | 模板/栏目 | 内容 | 口播 |")
    lines.append("|---|------|------|------|-----------|------|------|")
    for i, row in enumerate(sorted(data["shots"], key=lambda r: r["start"]), 1):
        span = row["end"] - row["start"]
        spoken = (row.get("spoken") or "").replace("|", "\\|")
        if len(spoken) > 42:
            spoken = spoken[:41] + "…"
        content = (row.get("content") or "").replace("|", "\\|")
        lines.append(f"| {i} | {fmt(row['start'])} | {fmt(row['end'])} | {span:.1f}s | {row.get('template','')} | {content} | {spoken} |")
    lines.append("")
    # sanity checks: gaps, overlaps, very short shots
    lines.append("## 自动核查")
    lines.append("")
    rows = sorted(data["shots"], key=lambda r: r["start"])
    problems = []
    for a, b in zip(rows, rows[1:]):
        if b["start"] < a["end"] - 0.001:
            problems.append(f"- 重叠：{a['shot']} 结束 {fmt(a['end'])} > {b['shot']} 开始 {fmt(b['start'])}")
    for row in rows:
        span = row["end"] - row["start"]
        if span < 0.7 and not any(k in row["shot"] for k in ("paper", "wipe", "outro-paper")):
            problems.append(f"- 过短：{row['shot']} 只有 {span:.2f}s")
    dur = data["duration"]
    last_end = max(r["end"] for r in rows)
    if abs(last_end - dur) > 0.5:
        problems.append(f"- 尾部不齐：最后镜头结束 {fmt(last_end)}，总时长 {fmt(dur)}")
    lines.extend(problems or ["- 未发现重叠、过短或尾部不齐"])
    lines.append("")

    text = "\n".join(lines)
    out = Path(args.out) if args.out else project / "storyboard.md"
    out.write_text(text, encoding="utf-8")
    print(f"storyboard: {out} ({len(rows)} shots)")
    if problems:
        print("PROBLEMS:", len(problems))
        sys.exit(1)


if __name__ == "__main__":
    main()
