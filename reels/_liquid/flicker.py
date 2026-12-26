#!/usr/bin/env python3
"""Generic glitch detector for a rendered video: a frame that differs strongly from BOTH neighbours while the neighbours match each other
(a dropped tile / patch / banner) is reported.  usage: flicker.py video.mp4 [width]"""
import subprocess, sys, numpy as np
path = sys.argv[1]
w, h = 216, 384
raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vf", f"scale={w}:{h}:flags=area,format=gray", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
fr = np.frombuffer(raw, dtype=np.uint8).reshape(-1, h, w).astype(np.float32)
n = len(fr)
bad = []
for i in range(1, n - 1):
    a = np.abs(fr[i] - fr[i - 1]).mean(); b = np.abs(fr[i + 1] - fr[i]).mean(); c = np.abs(fr[i + 1] - fr[i - 1]).mean()
    # a bright/dark rectangular patch: the max block difference is large on both sides, but the neighbours agree
    blk = lambda x, y_: np.abs(x - y_).reshape(h // 24, 24, w // 24, 24).mean((1, 3)).max()
    if blk(fr[i], fr[i - 1]) > 12 and blk(fr[i], fr[i + 1]) > 12 and blk(fr[i + 1], fr[i - 1]) < 0.4 * min(blk(fr[i], fr[i - 1]), blk(fr[i], fr[i + 1])):
        bad.append(i)
print(f"frames {n}, isolated single-frame glitches {len(bad)}", [round(i / 60, 2) for i in bad[:12]])
sys.exit(1 if bad else 0)
