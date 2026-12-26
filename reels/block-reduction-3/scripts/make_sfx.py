#!/usr/bin/env python3
"""assets/sfx.wav for block-reduction v2: calm bed under the voice-over, an opening hit at t=0, a crisp snap when the six blocks become one (the word ONE),
a rewind whoosh back to the full diagram, a snap + glass ping each time two or more blocks merge (colour-coded pitch), soft plucks when a rule appears, a reset whoosh."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; MD = T["MD"]
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
def snap(t0, f, g=1.0, pan=0.0):
    place(t0, hat(0.03, 3), 0.075 * g, pan=pan, wet=0.1); place(t0, tick(f * 2.0), 0.06 * g, pan=pan, wet=0.15)
    place(t0, glass_ping(f, 0.9), 0.05 * g, pan=pan, wet=0.28); place(t0, pluck(f / 2.0, 0.3, 0.6), 0.04 * g, pan=pan, wet=0.15)
# t = 0: hit
place(0.0, glass_ping(880.0, 1.0), 0.07, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.045, wet=0.15)
# hook: the blocks rush together (rising whoosh), snap on ONE, rewind whoosh + reversed ping back to the full diagram
place(T["h0"], svf(T["snap"] - T["h0"], 500.0, 5200.0, 4), 0.05, wet=0.2)
snap(T["snap"], 1568.0, 1.25); place(T["snap"] + 0.02, glass_ping(784.0, 1.1), 0.04, wet=0.3)
place(T["HR0"], svf(0.42, 5200.0, 500.0, 21), 0.055, wet=0.25)
place(T["HR0"] + 0.05, glass_ping(1568.0, 0.4)[::-1], 0.04, wet=0.2)
place(T["HR1"] - 0.02, tick(1318.5), 0.03, wet=0.2)
# a rising sweep under the rewind keeps the energy through the 3 s window: sine 300 -> 1000 Hz (log) with a swell, plus a rising glassy swish
k = int(0.85 * S.SR); tt = np.arange(k) / S.SR; fr = np.geomspace(300.0, 1000.0, k); ph = 2 * np.pi * np.cumsum(fr) / S.SR
rise = (np.sin(ph) + 0.3 * np.sin(2 * ph)) * np.sin(np.pi * (tt / 0.85) ** 1.6 / 1.0 * 0.5) ** 2 * np.minimum(1, tt / 0.01)
rise[-int(0.03 * S.SR):] *= np.linspace(1, 0, int(0.03 * S.SR))
place(2.2, rise, 0.045, wet=0.3); place(2.3, svf(0.7, 600.0, 4800.0, 31), 0.045, wet=0.25)
# the four moves
for k, (u, f) in enumerate([(T["m1"], 1318.5), (T["m2"], 1568.0), (T["m3"], 1046.5), (T["m4"], 880.0), (T["m5"], 783.99), (T["m6"], 659.26)]):
    place(u - 0.05, svf(0.7, 900.0, 3600.0, 5 + k), 0.03, wet=0.25)
    snap(u + 0.7, f, 1.0, pan=-0.2 + 0.13 * k)
soft = lambda tt, f, g=0.026, pan=0.0: place(tt, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
soft(T["par"], 523.25, pan=-0.2); soft(T["pick"], 587.33); soft(T["inner"], 659.26, pan=0.2); soft(T["ser"], 493.88); soft(T["outer"], 587.33, pan=-0.2); soft(T["five"], 698.46, pan=0.2)
place(T["tf"], glass_ping(987.77, 1.0), 0.04, wet=0.28)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
