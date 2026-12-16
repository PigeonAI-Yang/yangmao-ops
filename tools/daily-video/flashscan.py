"""Scan a rendered video for blank flash frames.

Two detectors, run over the whole file:
1. brightness spike: bright-pixel fraction jumps vs both neighbours
2. edge-energy dip: interior edge energy collapses vs both neighbours

Usage: python flashscan.py <video> [scan-width]
"""
import subprocess
import sys

import numpy as np

video = sys.argv[1]
w, h = 384, 216
sz = w * h
proc = subprocess.Popen([
    "ffmpeg", "-v", "error", "-i", video, "-vf", f"scale={w}:{h},format=gray",
    "-f", "rawvideo", "-pix_fmt", "gray", "-"
], stdout=subprocess.PIPE, bufsize=sz * 600)

bright = []
edges = []
n = 0
while True:
    buf = proc.stdout.read(sz)
    if len(buf) < sz:
        break
    a = np.frombuffer(buf, dtype=np.uint8).astype(np.float32).reshape(h, w)
    bright.append(float((a > 235).mean()))
    inner = a[18:190, 12:372]
    edges.append(float(np.abs(np.diff(inner, axis=1)).mean()))
    n += 1
proc.wait()
bf = np.array(bright)
en = np.array(edges)
print("frames:", n)

spikes = []
for i in range(1, n - 1):
    base = max(bf[i - 1], bf[i + 1])
    if bf[i] - base > 0.25 and bf[i] > 0.35:
        spikes.append(i)
print("brightness spikes:", len(spikes), spikes[:20])

dips = []
for i in range(1, n - 1):
    if en[i] < 3.0 and en[i] < 0.6 * min(en[i - 1], en[i + 1]) and min(en[i - 1], en[i + 1]) > 4.0:
        dips.append(i)
print("edge-energy dips:", len(dips), dips[:20])

two = []
for i in range(1, n - 2):
    if max(en[i], en[i + 1]) < 3.0 and min(en[i - 1], en[i + 2]) > 4.0:
        two.append(i)
print("two-frame dips:", len(two), two[:20])

if not spikes and not dips and not two:
    print("FLASH-SCAN PASS: no blank frames detected")
    sys.exit(0)
print("FLASH-SCAN FAIL")
sys.exit(1)
