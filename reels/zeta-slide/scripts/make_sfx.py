#!/usr/bin/env python3
"""assets/sfx.wav for "Slide zeta": A-minor groove (0.25 s grid), one hit at t = 0, a rising chime at each mark (0.707, 1, 2), quiz sting, reset swish; loop-safe."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR
place, pluck, glass_ping, hat, svf = S.place, S.pluck, S.glass_ping, S.hat, S.svf_whoosh
OST = [220.0, None, 330.0, None, 261.63, None, 330.0, None, 220.0, None, 392.0, None, 329.63, None, 261.63, None]
for i in range(int(DUR / 0.25)):
    te = i * 0.25
    place(te, hat(0.035, 100 + i % 7), 0.026 * (1.0 if i % 2 == 0 else 0.55), pan=(-0.4 if i % 2 else 0.4), wet=0.05)
    f = OST[i % 16]
    if f: place(te, pluck(f * 2, 0.28, 0.5), 0.038, pan=0.4 * (1 if (i // 2) % 2 else -1), wet=0.12)
place(-0.42, svf(0.42, 700.0, 5000.0, 77), 0.045, wet=0.1)
place(0.03, glass_ping(880.0, 1.0), 0.07, wet=0.2)
place(0.03, pluck(440.0, 0.6), 0.04, wet=0.1)
# the slide: a whoosh that starts with each move of the slider
for tm, a, b in [(1.0, 600.0, 2600.0), (5.5, 700.0, 3000.0), (9.0, 800.0, 3400.0), (13.0, 4200.0, 700.0)]:
    place(tm, svf(0.8, a, b, int(tm * 10)), 0.035, wet=0.15)
# every banner swap: a whoosh, a pluck on the next note of the A-minor line
NOTES = [440.0, 523.25, 659.26, 783.99, 880.0, 783.99, 659.26, 523.25, 440.0]
for k, tw in enumerate(T["stages"]):
    place(tw - 0.06, svf(0.35, 900.0, 4200.0, 40 + k), 0.05, wet=0.2)
    place(tw + 0.2, pluck(NOTES[k], 0.5), 0.04, wet=0.15)
# the marks: rising chimes A5, C6, E6
for k, (key, f, pan) in enumerate([("m1", 880.0, -0.4), ("m2", 1046.5, 0.0), ("m3", 1318.5, 0.4)]):
    tr = T[key]
    place(tr - 0.06, svf(0.3, 1200.0, 4600.0, 20 + k), 0.04, wet=0.15)
    place(tr + 0.02, glass_ping(f, 0.9), 0.06, pan=pan, wet=0.2)
    place(tr + 0.02, pluck(f / 2, 0.5), 0.04, pan=pan, wet=0.12)
# the quiz: a question motif (A4 C5 E5 ... G5)
place(T["quiz"] - 0.06, svf(0.4, 900.0, 4200.0, 11), 0.06, wet=0.2)
for j, f in enumerate([440.0, 523.25, 659.26, 783.99]):
    place(T["quiz"] + 0.2 + 0.25 * j, pluck(f, 0.5), 0.045, pan=-0.3 + 0.2 * j, wet=0.15)
place(T["reset"] - 0.05, svf(0.5, 5200.0, 900.0, 31), 0.04, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
