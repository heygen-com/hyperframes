#!/usr/bin/env python3
"""assets/sfx.wav for convolution-2x: hit at t=0; hook: paired ticks (left low, right high) while both outputs draw, rewind whoosh + riser; pulse ping, flip whoosh, soft slide ticks, peak pings (slow = lower, fast = higher), tail brackets, final chime, calm pad."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
place(0.0, glass_ping(880.0, 1.0), 0.07, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.045, wet=0.15); place(0.0, pluck(110.0, 0.6, 0.6), 0.05, wet=0.12); place(0.01, glass_ping(1760.0, 0.6), 0.04, wet=0.3)
# hook: both outputs drawing; left ticks lower and slower, right ticks higher and faster
t = 0.04
while t < T["R0"]:
    place(t, tick(700.0 + 1000.0 * t / T["R0"]), 0.016, pan=-0.45, wet=0.1); t += 1 / 11.0
t = 0.07
while t < T["R0"]:
    place(t, tick(1400.0 + 1800.0 * t / T["R0"]), 0.013, pan=0.45, wet=0.1); t += 1 / 16.0
place(T["k2"] - 0.05, glass_ping(1175.0, 0.6), 0.03, wet=0.25)
place(T["R0"], svf(0.42, 5200.0, 500.0, 21), 0.055, wet=0.25); place(T["R0"] + 0.05, glass_ping(1568.0, 0.4)[::-1], 0.04, wet=0.2)
k = int(0.85 * S.SR); tt = np.arange(k) / S.SR; fr = np.geomspace(300.0, 1000.0, k); ph = 2 * np.pi * np.cumsum(fr) / S.SR
rise = (np.sin(ph) + 0.3 * np.sin(2 * ph)) * np.sin(np.pi * (tt / 0.85) ** 1.6 * 0.5) ** 2 * np.minimum(1, tt / 0.01); rise[-int(0.03 * S.SR):] *= np.linspace(1, 0, int(0.03 * S.SR))
place(T["p1"] - 0.65, rise, 0.045, wet=0.3)
place(T["p1"], glass_ping(784.0, 1.0), 0.05, wet=0.3); place(T["p1"], pluck(196.0, 0.5, 0.5), 0.05, wet=0.15)
place(T["F0"], svf(0.7, 700.0, 4200.0, 8), 0.04, wet=0.25); place(T["F1"] - 0.05, tick(2400.0), 0.04, wet=0.2); place(T["F1"] - 0.05, glass_ping(987.77, 0.7), 0.04, wet=0.25)
# slide: soft ticks while the overlap grows, pitch up
t = T["S0"]
while t < T["S1"]:
    place(t, tick(900.0 + 900.0 * (t - T["S0"]) / (T["S1"] - T["S0"])), 0.01, pan=0.0, wet=0.08); t += 1 / 9.0
place(T["S1"], glass_ping(1318.5, 0.9), 0.035, wet=0.28)
# peaks: slow = lower, fast = higher, then the tails
place(T["p3"], glass_ping(659.26, 1.0), 0.045, pan=-0.35, wet=0.28); place(T["p3"] + 0.25, glass_ping(987.77, 1.0), 0.045, pan=0.35, wet=0.28)
place(T["p4"] + 0.5, pluck(440.0, 0.5, 0.4), 0.03, pan=-0.3, wet=0.2); place(T["p4"] + 0.62, pluck(659.26, 0.5, 0.4), 0.03, pan=0.3, wet=0.2)
place(T["p5"], glass_ping(1318.5, 1.0), 0.04, wet=0.3); place(T["p5"], glass_ping(1568.0, 1.0), 0.032, wet=0.3); place(T["p5"], pluck(392.0, 0.9, 0.5), 0.035, wet=0.2)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
