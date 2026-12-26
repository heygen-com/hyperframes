#!/usr/bin/env python3
"""assets/sfx.wav for block-reduction: calm bed under the voice-over (soft pad, opening hit) and accents only: a glass ping when each move lands
(colour-coded pitch: parallel high, feedback mid, series low-mid), a soft pluck when each rule appears, the recap chips, a soft whoosh at the reset."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; MD = T["MD"]
place, pluck, glass_ping, svf = S.place, S.pluck, S.glass_ping, S.svf_whoosh
place(0.0, glass_ping(880.0, 1.0), 0.06, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.035, wet=0.15)
soft = lambda tt, f, g=0.024, pan=0.0: place(tt, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
soft(T["six"], 523.25, pan=-0.2); soft(T["loops"], 659.26, pan=0.2); soft(T["one"], 783.99)
for k, (u, f) in enumerate([(T["u1"], 1318.5), (T["u2"], 1046.5), (T["u3"], 880.0), (T["u4"], 1568.0)]):
    place(u - 0.05, svf(0.4, 900.0, 3200.0, 5 + k), 0.022, wet=0.25)
    for j, m in enumerate([1.0, 1.25, 1.5]): place(u + MD - 0.1 + 0.09 * j, glass_ping(f * m / 1.0, 0.9), 0.034, pan=-0.2 + 0.2 * j, wet=0.25)
soft(T["par"], 523.25, pan=-0.2); soft(T["rule"], 587.33); soft(T["g2h1"], 659.26, pan=0.2); soft(T["ser"], 493.88); soft(T["outer"], 587.33, pan=-0.2); soft(T["h2"], 698.46, pan=0.2)
for tt, f in [(T["padd"], 659.26), (T["smul"], 783.99), (T["fdiv"], 987.77)]: place(tt, glass_ping(f, 0.8), 0.03, wet=0.25)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
