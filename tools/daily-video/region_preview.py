"""Coordinate preview tool for camera-region verification.

Draws proposed camera regions on the source asset so the AI operator can
verify zero-render whether a zoom/focus target actually covers the intended
text. This is the mandated pre-render check in the image-slot camera
pipeline: coordinates are facts read off the image, and this tool is how
they get confirmed before any rendering happens.

Usage:
    python tools/daily-video/region_preview.py <image> --region x,y,w,h[,label] [--region ...] [--grid N] --out preview.png

Regions are normalized (0-1) against the image dimensions. Multiple regions
may be drawn in different colors. --grid overlays a 10x10 (or NxN) reference
grid for estimating coordinates in the first place.
"""
import argparse
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

COLORS = ["#ff3333", "#ffaa00", "#22aa44", "#2266ff", "#aa33cc"]


def parse_region(text):
    parts = text.split(",")
    if len(parts) not in (4, 5):
        raise argparse.ArgumentTypeError("region must be x,y,w,h[,label]")
    try:
        x, y, w, h = (float(p) for p in parts[:4])
    except ValueError:
        raise argparse.ArgumentTypeError("region coordinates must be numbers")
    label = parts[4] if len(parts) == 5 else None
    return x, y, w, h, label


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("--region", action="append", type=parse_region, default=[])
    ap.add_argument("--grid", type=int, default=0, help="overlay an NxN reference grid (default 10 when flag is N)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--scale", type=float, default=1.0, help="display scale factor for the output image")
    args = ap.parse_args()

    img = Image.open(args.image).convert("RGB")
    W, H = img.size
    if args.scale != 1.0:
        img = img.resize((int(W * args.scale), int(H * args.scale)))
    w, h = img.size
    canvas = img.copy()
    d = ImageDraw.Draw(canvas, "RGBA")

    if args.grid:
        n = args.grid if args.grid > 1 else 10
        for i in range(1, n):
            x = w * i / n
            y = h * i / n
            d.line([(x, 0), (x, h)], fill=(0, 0, 0, 70), width=1)
            d.line([(0, y), (w, y)], fill=(0, 0, 0, 70), width=1)
        for i in range(n):
            for j in range(n):
                d.text((w * i / n + 4, h * j / n + 2), f"{i/ n:.1f},{j/n:.1f}", fill=(0, 0, 0, 130))

    report = []
    for idx, (rx, ry, rw, rh, label) in enumerate(args.region):
        color = COLORS[idx % len(COLORS)]
        x0, y0 = rx * w, ry * h
        x1, y1 = (rx + rw) * w, (ry + rh) * h
        problems = []
        if rx < 0 or ry < 0 or rx + rw > 1.0001 or ry + rh > 1.0001:
            problems.append("OUT OF BOUNDS")
        if rw <= 0 or rh <= 0:
            problems.append("EMPTY REGION")
        lw = max(3, int(min(w, h) / 180))
        d.rectangle([x0, y0, x1, y1], outline=color, width=lw)
        # shade outside the region lightly to simulate focus look
        if idx == 0 and len(args.region) == 1:
            overlay = Image.new("RGBA", canvas.size, (0, 0, 0, 90))
            hole = Image.new("L", canvas.size, 0)
            hd = ImageDraw.Draw(hole)
            hd.rectangle([x0, y0, x1, y1], fill=255)
            canvas.paste(Image.alpha_composite(canvas.convert("RGBA"), overlay).convert("RGB"), (0, 0))
            canvas = Image.composite(img, canvas, hole)
            d = ImageDraw.Draw(canvas, "RGBA")
            d.rectangle([x0, y0, x1, y1], outline=color, width=lw)
        tag = label or f"r{idx}"
        d.rectangle([x0, max(0, y0 - 22), x0 + 12 + 9 * len(tag), y0], fill=color)
        d.text((x0 + 5, max(0, y0 - 20)), tag, fill="white")
        status = " ".join(problems) if problems else "ok"
        report.append(f"{tag}: [{rx},{ry},{rw},{rh}] px=({x0:.0f},{y0:.0f})-({x1:.0f},{y1:.0f}) {status}")
        print(report[-1], flush=True)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out)
    print(f"preview: {out}", flush=True)
    if any("OUT OF BOUNDS" in r or "EMPTY" in r for r in report):
        sys.exit(2)


if __name__ == "__main__":
    main()
