"""Span-level preview renderer for OpenMotion daily episodes.

Renders a time range of a review project to a phone-size MP4 with the mixed
audio track already attached, plus verification frames at the mandated
density (2-4 frames per second for clips under 60 s). This is the standard
"fix-verify loop" tool: after changing the builder or a composition, preview
only the affected seconds instead of re-rendering the whole episode.

Usage:
    python tools/daily-video/span_preview.py <project> <start_sec> <end_sec> <out_dir>
        [--full] [--no-audio] [--frames-per-second N]

Frame math: phone renders run at 15 fps, full renders at 30 fps; video frame
F corresponds to timeline second F/fps. The audio splice seeks the same
number of seconds into assets/current/mix.wav.
"""
import argparse
import math
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
RENDERER = HERE / "render-edition.mjs"


def run(cmd, **kw):
    print("+", " ".join(str(c) for c in cmd), flush=True)
    subprocess.run([str(c) for c in cmd], check=True, **kw)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("project")
    ap.add_argument("start", type=float, help="timeline seconds")
    ap.add_argument("end", type=float, help="timeline seconds")
    ap.add_argument("out")
    ap.add_argument("--full", action="store_true", help="1920px/30fps instead of 390px/15fps")
    ap.add_argument("--no-audio", action="store_true")
    ap.add_argument("--frames-per-second", type=float, default=3.0)
    args = ap.parse_args()

    project = Path(args.project)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    fps = 30 if args.full else 15
    if args.start >= args.end:
        raise SystemExit("start must be before end")
    first = math.floor(args.start * fps)
    last = math.ceil(args.end * fps)
    print(f"span {args.start}-{args.end}s -> frames {first}:{last} @ {fps}fps", flush=True)

    run(["node", RENDERER, project, out, f"{first}:{last}", first, 1, "full" if args.full else "phone"])
    part = out / "part-0.mp4"
    if not part.exists():
        raise SystemExit("renderer produced no part-0.mp4")

    final = out / "preview.mp4"
    if args.no_audio:
        part.replace(final)
    else:
        mix = project / "assets/current/mix.wav"
        if not mix.exists():
            raise SystemExit(f"missing mix: {mix}")
        # audio timeline aligns to the same clock: frame first sits at first/fps seconds
        run(["ffmpeg", "-y", "-v", "error", "-i", part,
             "-ss", f"{first / fps:.6f}", "-i", mix,
             "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-shortest", final])

    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", final],
        capture_output=True, text=True, check=True)
    dur = float(probe.stdout.strip())
    print(f"preview: {final} ({dur:.2f}s, {final.stat().st_size} bytes)", flush=True)

    frames_dir = out / "verify-frames"
    frames_dir.mkdir(exist_ok=True)
    density = args.frames_per_second if dur < 60 else 1.0
    count = max(2, int(dur * density))
    run(["ffmpeg", "-y", "-v", "error", "-i", final, "-vf", f"fps={density}", "-vframes", str(count),
         frames_dir / "f-%03d.jpg"])
    print(f"verify frames: {count} @ {density}/s -> {frames_dir}", flush=True)


if __name__ == "__main__":
    main()
