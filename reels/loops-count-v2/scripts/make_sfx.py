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
# loops: rising chimes; pairs / triples: a bright chime when valid, a low dull note when the loops touch
LF = [880.0, 987.8, 1046.5, 1174.7]
for k, tr in enumerate(T["l"]):
    place(tr - 0.06, svf(0.25, 1200.0, 4600.0, 20 + k), 0.04, wet=0.15)
    place(tr + 0.02, glass_ping(LF[k], 0.8), 0.06, pan=-0.4 + 0.27 * k, wet=0.2); place(tr + 0.02, pluck(LF[k] / 2, 0.4), 0.04, wet=0.12)
PF = [1046.5, 1174.7, 1318.5, 1568.0, 1318.5, 1760.0]
for k, tr in enumerate(T["p"]):
    place(tr + 0.25, (glass_ping(PF[k], 0.7) if sched["OKP"][k] else glass_ping(196.0, 0.7)), 0.06 if sched["OKP"][k] else 0.075, pan=-0.3 + 0.12 * k, wet=0.2)
    place(tr + 0.25, pluck(PF[k] / 2 if sched["OKP"][k] else 110.0, 0.4), 0.04, wet=0.12)
for k, tr in enumerate(T["tr"]):
    f = [1174.7, 1318.5, 1568.0, 1760.0][k]
    place(tr + 0.25, (glass_ping(f, 0.7) if sched["OKT"][k] else glass_ping(196.0, 0.7)), 0.06 if sched["OKT"][k] else 0.075, pan=0.3 - 0.2 * k, wet=0.2)
    place(tr + 0.25, pluck(f / 2 if sched["OKT"][k] else 110.0, 0.4), 0.04, wet=0.12)
place(T["q"] + 0.25, glass_ping(196.0, 0.8), 0.08, wet=0.2); place(T["q"] + 0.25, pluck(110.0, 0.5), 0.05, wet=0.1)
for k, tw in enumerate([T["p"][0], T["tr"][0], T["q"]]):
    place(tw - 0.06, svf(0.3, 900.0, 4200.0, 30 + k), 0.04, wet=0.15)
for k, tw in enumerate([T["d"], T["t"]]):
    place(tw - 0.06, svf(0.4, 900.0, 4600.0, 40 + k), 0.055, wet=0.2)
    for j, f in enumerate([523.25, 659.26, 783.99, 1046.5]):
        place(tw + 0.2 + 0.25 * j, pluck(f * (1.0 if k == 0 else 1.5), 0.5), 0.04, pan=-0.3 + 0.2 * j, wet=0.15)
place(T["reset"] - 0.05, svf(0.5, 5200.0, 900.0, 31), 0.04, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
