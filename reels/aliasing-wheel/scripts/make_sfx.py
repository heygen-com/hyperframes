#!/usr/bin/env python3
"""assets/sfx.wav for aliasing-wheel: a calm bed under the voice-over (soft pad, one opening hit) and a few accents only:
the section changes, a soft falling sweep while camera B's knob slides to 9 pictures/s, a ping when the wheel freezes, the rule card."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR
place, pluck, glass_ping, svf = S.place, S.pluck, S.glass_ping, S.svf_whoosh
place(0.0, glass_ping(880.0, 1.0), 0.06, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.035, wet=0.15)
soft = lambda tt, f, g=0.024, pan=0.0: place(tt, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
soft(T["wheel"], 523.25, pan=-0.2); soft(T["camB"], 659.26, pan=0.25)
soft(T["between"], 587.33, pan=0.25); soft(T["almost"], 659.26); soft(T["eye"], 783.99, pan=0.25)
place(T["alias"] - 0.2, svf(0.45, 700.0, 3600.0, 13), 0.024, wet=0.25)
soft(T["slower"], 523.25, pan=-0.2); soft(T["fast"] + 0.8, 392.0, pan=0.2)
place(T["R1"], svf(T["D1"], 2400.0, 700.0, 29), 0.02, pan=0.25, wet=0.25)
for j, f in enumerate([880.0, 1108.7, 1318.5]): place(T["R1"] + T["D1"] + 0.08 * j, glass_ping(f, 0.9), 0.035, pan=0.3, wet=0.25)
for j, f in enumerate([880.0, 1318.5, 1760.0]): place(T["rule"] - 0.1 + 0.12 * j, glass_ping(f, 1.0), 0.04, pan=-0.2 + 0.2 * j, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
