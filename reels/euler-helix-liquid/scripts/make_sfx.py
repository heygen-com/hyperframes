#!/usr/bin/env python3
"""assets/sfx.wav for the light "Euler's identity in 3D": A-minor groove on the 0.25 s grid (120 bpm), one hit at t = 0,
a glass bell each time the point lands on -1 (every 3 s), whoosh + pluck + ping at the caption swaps, a cos/sin quadrature voice (L/R) as a pad. Loop-safe."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
DUR = S.DUR
place, pluck, glass_ping, hat, svf = S.place, S.pluck, S.glass_ping, S.hat, S.svf_whoosh
OST = [220.0, None, 330.0, None, 261.63, None, 330.0, None, 220.0, None, 392.0, None, 329.63, None, 261.63, None]
for i in range(int(DUR / 0.25)):
    te = i * 0.25
    place(te, hat(0.035, 100 + i % 7), 0.026 * (1.0 if i % 2 == 0 else 0.55), pan=(-0.4 if i % 2 else 0.4), wet=0.05)
    f = OST[i % 16]
    if f: place(te, pluck(f * 2, 0.28, 0.5), 0.038, pan=0.4 * (1 if (i // 2) % 2 else -1), wet=0.12)
# the opening hit: a short riser landing on t = 0 (wrapped from the end), one glass ping and a pluck on A
place(-0.42, svf(0.42, 700.0, 5000.0, 77), 0.045, wet=0.1)
place(0.03, glass_ping(880.0, 1.0), 0.07, wet=0.2)
place(0.03, pluck(440.0, 0.6), 0.04, wet=0.1)
# the point lands on -1 (theta = pi mod 2 pi): a glass bell
for te in sched["EV"]:
    place(te + 0.02, glass_ping(659.26, 0.8), 0.04, pan=0.0, wet=0.25)
# the caption swaps: a whoosh, then one pluck on the stage note and a soft ping an octave up
STAGE = {1: 440.0, 2: 523.25, 3: 659.26, 4: 880.0, 5: 587.33}
for sw, g in sched["swaps"]:
    place(sw - 0.06, svf(0.4, 900.0, 4200.0, int(sw * 100)), 0.07, wet=0.2)
    place(sw + 0.20, pluck(STAGE[g], 0.5), 0.05, wet=0.15)
    place(sw + 0.20, glass_ping(STAGE[g] * 2, 0.7), 0.03, pan=0.2, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
# the quadrature voice: cos on the left, sin on the right (the point of the unit circle, heard as a rotating phase)
ph = 2 * np.pi * 220.0 * S.t
S.dry[0] += 0.012 * np.cos(ph); S.dry[1] += 0.012 * np.sin(ph)
S.finish()
