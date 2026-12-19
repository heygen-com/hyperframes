#!/usr/bin/env python3
"""Tighten the pauses of one continuous TTS take without touching any word: only the silent middle of a pause is removed (30 ms equal-power
crossfade inside the silence). Sentence pauses -> 0.48 s, pauses inside a sentence -> at most 0.36 s. Writes take_edit.wav (24 kHz) and
lines.json: start / duration of each script line inside the edited take, plus each line's pause anchors (for re-timing the visuals)."""
import json, re, subprocess, sys
import numpy as np
from scipy.io import wavfile
SRC, LINES_N = sys.argv[1], 6
CHARS = [56, 83, 62, 55, 29, 46]                       # characters per script line (expected position of sentence ends)
sr, x = wavfile.read(SRC); x = x.astype(np.float64) / 32768

def pauses(sig, thr=-40, dmin=0.15):
    p = "/tmp/_p.wav"; wavfile.write(p, sr, (sig * 32767).astype(np.int16))
    o = subprocess.run(["ffmpeg", "-i", p, "-af", f"silencedetect=n={thr}dB:d={dmin}", "-f", "null", "-"], capture_output=True, text=True).stderr
    s = [float(v) for v in re.findall(r"silence_start: ([0-9.]+)", o)]; e = [float(v) for v in re.findall(r"silence_end: ([0-9.]+)", o)]
    return list(zip(s, e[:len(s)] + [len(sig) / sr] * (len(s) - len(e))))

P = pauses(x)
on = P[0][1] if P and P[0][0] < 0.01 else 0.0                         # speech start / end
off = P[-1][0] if P and P[-1][1] >= len(x) / sr - 0.01 else len(x) / sr
inner = [(a, b) for a, b in P if a > on + 0.05 and b < off - 0.05]
# merge pauses split by a tiny blip (< 0.12 s of sound between them)
m = []
for a, b in inner:
    if m and a - m[-1][1] < 0.12: m[-1] = (m[-1][0], b)
    else: m.append((a, b))
inner = m
# sentence boundaries: for each expected end (character fraction), the nearest long pause, in order
span = off - on; cum = np.cumsum(CHARS)[:-1] / sum(CHARS); bounds = []; last = -1
for f in cum:
    exp = on + f * span; cand = [(abs((a + b) / 2 - exp), k) for k, (a, b) in enumerate(inner) if b - a >= 0.4 and k > last]
    k = min(cand)[1]; bounds.append(k); last = k
print("sentence pauses:", [tuple(round(v, 2) for v in inner[k]) for k in bounds])
# build the edit: keep [on-0.06, off+0.25]; shorten each pause by cutting its middle
keepA, keepB = max(0, on - 0.06), min(len(x) / sr, off + 0.25)
segs = []; t = keepA
for k, (a, b) in enumerate(inner):
    target = 0.48 if k in bounds else min(b - a, 0.36)
    cut = (b - a) - target
    if cut > 0.03:
        c0 = a + (b - a - cut) / 2; segs.append((t, c0)); t = c0 + cut
segs.append((t, keepB))
X = 0.03; n = int(X * sr); fo = np.cos(np.linspace(0, np.pi / 2, n)) ; fi = np.sin(np.linspace(0, np.pi / 2, n))
out = x[int(segs[0][0] * sr):int(segs[0][1] * sr)].copy()
tmap = [(segs[0][0], 0.0)]                                            # (original time, edited time) at each segment start
for a, b in segs[1:]:
    seg = x[int(a * sr) - n // 2:int(b * sr)].copy()
    tail = out[-n:].copy(); out = out[:-n]
    tmap.append((a - (n // 2) / sr, len(out) / sr))
    out = np.concatenate([out, tail * fo + seg[:n] * fi, seg[n:]])
f = int(0.012 * sr); out[:f] *= np.linspace(0, 1, f); f = int(0.15 * sr); out[-f:] *= np.cos(np.linspace(0, np.pi / 2, f))
wavfile.write("take_edit.wav", sr, (np.clip(out, -1, 1) * 32767).astype(np.int16))
E = len(out) / sr
# line starts/durations in the edited take, and each line's internal pause anchors
P2 = pauses(out)
on2 = P2[0][1] if P2 and P2[0][0] < 0.01 else 0.0
off2 = P2[-1][0] if P2 and P2[-1][1] >= E - 0.01 else E
inner2 = []
for a, b in [(a, b) for a, b in P2 if a > on2 + 0.05 and b < off2 - 0.05]:
    if inner2 and a - inner2[-1][1] < 0.12: inner2[-1] = (inner2[-1][0], b)
    else: inner2.append((a, b))
long2 = sorted(sorted(range(len(inner2)), key=lambda k: inner2[k][1] - inner2[k][0])[-5:])
starts = [on2] + [inner2[k][1] for k in long2]; ends = [inner2[k][0] for k in long2] + [off2]
lines = []
for i in range(LINES_N):
    ps = [(round(a - starts[i], 3), round(b - starts[i], 3)) for a, b in inner2 if a > starts[i] and b < ends[i]]
    lines.append({"start": round(starts[i], 3), "dur": round(ends[i] - starts[i], 3), "pauses": ps})
json.dump({"take": "take_edit.wav", "len": round(E, 3), "lines": lines}, open("lines.json", "w"), indent=1)
print(f"edited take {E:.2f} s (speech {off2 - on2:.2f} s); original {len(x) / sr:.2f} s")
for i, l in enumerate(lines, 1): print(i, l)
