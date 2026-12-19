#!/usr/bin/env python3
"""assets/sfx.wav for "Spot the mistake": A-minor groove on the 0.25 s grid, one hit at t = 0, rows pop in, a low warning pair when the wrong step is ringed,
three rising chimes for the fixes, a result arpeggio, a reset swish. Loop-safe."""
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
# rows pop in
for tr, f in [(T["row2"], 523.25), (T["row3"], 659.26)]:
    place(tr - 0.04, svf(0.3, 900.0, 3600.0, int(tr * 10)), 0.045, wet=0.15)
    place(tr + 0.02, pluck(f, 0.4), 0.04, wet=0.12)
# the 3-2-1 countdown: a glass tick each second, the last one higher
for k, tr in enumerate(T["cd"]):
    place(tr + 0.02, glass_ping([659.26, 659.26, 880.0][k], 0.5), 0.06, wet=0.2)
    place(tr + 0.02, pluck(220.0, 0.3), 0.04, wet=0.1)
place(T["think"] - 0.06, svf(0.3, 900.0, 3600.0, 15), 0.04, wet=0.15)
place(T["think"] + 0.2, pluck(523.25, 0.4), 0.04, wet=0.12)
# the warning: a whoosh, then two falling notes (E5 -> C5) and a low A
place(T["warn"] - 0.06, svf(0.4, 900.0, 4200.0, 11), 0.06, wet=0.2)
place(T["warn"] + 0.2, glass_ping(659.26, 0.6), 0.055, pan=-0.2, wet=0.2)
place(T["warn"] + 0.45, glass_ping(523.25, 0.8), 0.055, pan=0.2, wet=0.2)
place(T["warn"] + 0.2, pluck(220.0, 0.6), 0.05, wet=0.1)
# the three fixes: rising chimes A5, C6, E6
for k, (key, f, pan) in enumerate([("fix1", 880.0, -0.4), ("fix2", 1046.5, 0.0), ("fix3", 1318.5, 0.4)]):
    tr = T[key]
    place(tr - 0.06, svf(0.3, 1200.0, 4600.0, 20 + k), 0.04, wet=0.15)
    place(tr + 0.02, glass_ping(f, 0.9), 0.06, pan=pan, wet=0.2)
    place(tr + 0.02, pluck(f / 2, 0.5), 0.04, pan=pan, wet=0.12)
for j, f in enumerate([440.0, 523.25, 659.26, 880.0, 1318.5]):
    place(T["result"] + 0.125 * j, pluck(f, 0.5), 0.04, pan=-0.3 + 0.15 * j, wet=0.15)
place(T["result"] + 0.02, glass_ping(1760.0, 1.0), 0.04, wet=0.2)
place(T["reset"] - 0.05, svf(0.5, 5200.0, 900.0, 31), 0.04, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
