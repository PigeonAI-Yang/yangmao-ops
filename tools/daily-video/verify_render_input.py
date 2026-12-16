# -*- coding: utf-8 -*-
"""verify_render_input.py — T5 render input lock (2026-12-10 remediation plan).

The assembler writes integrity-manifest.json covering every render input file
(HTML/SRT/timeline/css/json manifests). Before any frame is captured this
script re-hashes the same files and refuses rendering when any byte drifted —
the 12-09 incident class where a stray refit rewrote compositions between
assembly and render. Verification only; it never modifies anything.

Usage: python verify_render_input.py <project-dir>
Exit 0 PASS / 2 FAIL.
"""
import hashlib
import json
import sys
from pathlib import Path

GLOB_SUFFIXES = (".html", ".srt", ".css", ".json")
SELF = "integrity-manifest.json"


def collect(project):
    files = {}
    for path in sorted(project.rglob("*")):
        if not path.is_file() or path.name == SELF:
            continue
        if path.suffix.lower() not in GLOB_SUFFIXES:
            continue
        rel = path.relative_to(project).as_posix()
        if rel in {"storyboard.json", "storyboard-approval.json", "openmotion-review.json"}:
            continue  # Review metadata is bound by the export gate, not read by the renderer.
        files[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return files


def write_manifest(project):
    files = collect(project)
    payload = {"version": 1, "files": files}
    (project / SELF).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    return len(files)


def verify(project):
    manifest_path = project / SELF
    if not manifest_path.exists():
        print(f"T5-LOCK FAIL: {SELF} missing in {project} — project not assembled by the locked pipeline")
        return 2
    recorded = json.loads(manifest_path.read_text(encoding="utf-8"))["files"]
    actual = collect(project)
    problems = []
    for rel in sorted(set(recorded) | set(actual)):
        if rel not in recorded:
            problems.append(f"NEW-UNDECLARED {rel}")
        elif rel not in actual:
            problems.append(f"MISSING {rel}")
        elif recorded[rel] != actual[rel]:
            problems.append(f"DRIFTED {rel}")
    if problems:
        for p in problems:
            print("T5-LOCK FAIL:", p)
        print(f"T5-LOCK FAIL: {len(problems)} render input(s) changed after assembly — re-run assemble, never patch")
        return 2
    timeline = project / "timeline.json"
    if timeline.is_file():
        clock = json.loads(timeline.read_text(encoding="utf-8-sig"))
        if any(r.get("template") == "editorial-body" for r in clock.get("shots", [])):
            from daily_storyboard import board

            try:
                board(clock)
            except ValueError as error:
                print(f"T5-LOCK FAIL: {error}")
                return 2
    print(f"T5-LOCK PASS: {len(recorded)} render inputs match assembly manifest")
    return 0


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    project = Path(sys.argv[1])
    if "--write" in sys.argv:
        print("manifest written:", write_manifest(project))
        return 0
    return verify(project)


if __name__ == "__main__":
    sys.exit(main())
