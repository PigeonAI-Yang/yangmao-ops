"""Check actual daily OpenMotion caption times against the clean packaging windows."""

import argparse
import json
from pathlib import Path

from openmotion_packaging import fixed_opening_lines


def conflicts(timeline):
    shots = timeline["shots"]
    captions = timeline["captions"]
    if not captions or not any(s["shot"] == "opening-animation" for s in shots):
        raise ValueError("Expected aligned captions and the daily opening animation")
    windows = {"opening-animation", "summary-to-body", *timeline.get("insert_windows", {})}
    welcomes = {fixed_opening_lines(locale)[0] for locale in ("zh-CN", "zh-Hant")}
    for shot in shots:
        if shot["shot"] not in windows:
            continue
        for cue in captions:
            if (shot["shot"] == "opening-animation" and cue is captions[0] and
                    cue["text"] in welcomes and cue["start"] == shot["start"] == 0 and
                    0 < cue["end"] <= shot["end"] + .000001):
                continue
            if (shot["shot"] == "opening-animation" and len(captions) > 1 and cue is captions[1]
                    and (captions[0]["text"], cue["text"]) in {fixed_opening_lines(k) for k in ("zh-CN", "zh-Hant")}
                    and captions[0]["end"] <= cue["start"] and abs(cue["start"] - 1.85) < .000001
                    and abs(cue["end"] - 3.29) < .000001):
                continue
            start = max(shot["start"], cue["start"])
            end = min(shot["end"], cue["end"])
            if end - start > 0.000001:
                yield f"{shot['shot']} {start:.3f}–{end:.3f}s: {cue['text']}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("timeline", type=Path)
    path = parser.parse_args().timeline
    problems = list(conflicts(json.loads(path.read_text(encoding="utf-8-sig"))))
    for problem in problems:
        print(problem)
    raise SystemExit(bool(problems))
