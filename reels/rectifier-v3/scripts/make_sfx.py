#!/usr/bin/env python3
"""assets/sfx.wav for rectifier v3: a calm bed under the voice-over. Soft pad, one opening hit, quiet plucks on the gate pulses only while
the voice introduces the six thyristors (each thyristor its own note), and a few accents: view changes, the load swap, the two final tags."""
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
NOTE = {1: 440.0, 2: 523.25, 3: 587.33, 4: 659.26, 5: 783.99, 6: 880.0}           # one note per thyristor
for tp, k in sched["PULSES"]: place(tp, pluck(NOTE[k], 0.35, 0.35), 0.014, pan=-0.3 + 0.12 * (k - 1), wet=0.2)
place(T["single"][0] - 0.2, svf(0.45, 700.0, 3600.0, 11), 0.026, wet=0.25)
place(T["swap"] - 0.1, svf(0.45, 3800.0, 800.0, 23), 0.026, wet=0.25)
place(T["swap"] + 0.4, glass_ping(1046.5, 0.8), 0.03, wet=0.25)
place(T["single"][1] - 0.2, svf(0.45, 700.0, 3600.0, 31), 0.024, wet=0.25)
place(T["tagL"], glass_ping(1318.5, 0.8), 0.03, pan=-0.3, wet=0.25); place(T["tagC"], glass_ping(1568.0, 0.8), 0.03, pan=0.3, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
