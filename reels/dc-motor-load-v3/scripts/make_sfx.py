#!/usr/bin/env python3
"""assets/sfx.wav for dc-motor-load: calm pad bed + t=0 hit; two motor whirrs whose pitch follows each motor's true speed (left / right pan, quiet);
load applied: pad thump + current riser; load released: soft whoosh; a ping at every equation change; closing chime."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; HZ = sched["HZ"]
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
place(0.0, glass_ping(880.0, 1.0), 0.07, wet=0.25); place(0.0, pluck(330.0, 0.7), 0.05, wet=0.15)
place(0.0, svf(0.35, 300.0, 3000.0, 6), 0.04, wet=0.2)
# motor whirrs: pitch from the true speed (115..250 Hz), a few harmonics, slow tremolo from the 12-wedge rotation; periodic in DUR
tt = S.t
for side, pan in ((0, -0.45), (1, 0.45)):
    w = np.interp(tt * HZ, np.arange(len(sched["W"][side])), sched["W"][side])
    f = 70.0 + 1.1 * w                                   # 119 rad/s -> 201 Hz, 80 rad/s -> 158 Hz
    def cph(fr):                                          # integrated phase, rescaled so the total is a whole number of cycles (seamless loop)
        P = np.cumsum(fr) / S.SR; return 2 * np.pi * P * (round(P[-1]) / P[-1])
    ph = cph(f); tp = cph(9 * w / 119.0)
    v = (np.sin(ph) + 0.45 * np.sin(2 * ph) + 0.22 * np.sin(3 * ph)) * (0.55 + 0.45 * np.sin(tp))
    v *= 0.012
    S.dry[0] += v * (1 - pan) / 1.0; S.dry[1] += v * (1 + pan) / 1.0; S.send += v * 0.08
soft = lambda t, f, g=0.03, pan=0.0: place(t, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
# load released / applied
place(T["rel0"], svf(0.5, 2500.0, 500.0, 9), 0.035, pan=0.4, wet=0.25)
place(T["app0"], pluck(110.0, 0.5, 0.6), 0.09, pan=0.4, wet=0.2); place(T["app0"], tick(500.0), 0.05, pan=0.4, wet=0.1)
for i in range(6): place(T["app0"] + 0.1 * i, glass_ping(660.0 * (1 + 0.12 * i), 0.4), 0.028, pan=0.4, wet=0.25)    # current climbing
# equation changes
for k, f in (("same", 659.26), ("slow", 523.25), ("emf", 587.33), ("cur", 698.46), ("less", 783.99), ("tq", 880.0)):
    soft(T[k], f, 0.03)
place(T["emf"] - 0.1, glass_ping(987.77, 1.0), 0.03, wet=0.28)
place(T["cur"] - 0.05, glass_ping(1174.7, 1.0), 0.03, wet=0.28)
place(T["dem"], glass_ping(1318.5, 1.0), 0.04, wet=0.3); place(T["dem"], glass_ping(1760.0, 1.0), 0.025, wet=0.3)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
