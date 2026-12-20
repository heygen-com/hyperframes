#!/usr/bin/env python3
"""assets/sfx.wav for trig-hexagon: opening hit at t=0, swarm whoosh + suck-in riser + snap on "hexagon", a rising-pitch ping per counted identity, soft pluck per spoke, triangle chords, final chime, reset whoosh, calm pad."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; CNT = sched["CNT"]; EV = sched["EV"]
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
place(0.0, glass_ping(880.0, 1.0), 0.07, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.045, wet=0.15); place(0.0, pluck(110.0, 0.6, 0.6), 0.06, wet=0.12); place(0.01, glass_ping(1760.0, 0.6), 0.04, wet=0.3)
# hook: swarm ticks, suck-in whoosh + riser, snap on "hexagon"
t = 0.05
while t < 0.85:
    place(t, tick(1200.0 + 1800.0 * (t / 0.85)), 0.014, pan=(-0.4 if int(t * 12) % 2 else 0.4), wet=0.1); t += 1 / 18.0
place(0.8, svf(0.95, 700.0, 5200.0, 9), 0.05, wet=0.25)
k = int(0.9 * S.SR); tt = np.arange(k) / S.SR; fr = np.geomspace(260.0, 1100.0, k); ph = 2 * np.pi * np.cumsum(fr) / S.SR
rise = (np.sin(ph) + 0.3 * np.sin(2 * ph)) * np.sin(np.pi * (tt / 0.9) ** 1.6 * 0.5) ** 2 * np.minimum(1, tt / 0.01); rise[-int(0.03 * S.SR):] *= np.linspace(1, 0, int(0.03 * S.SR))
place(0.85, rise, 0.045, wet=0.3)
sn = T["h2"]
place(sn, hat(0.03, 3), 0.07, wet=0.1); place(sn, tick(3000.0), 0.055, wet=0.15); place(sn, glass_ping(1568.0, 0.9), 0.055, wet=0.3); place(sn, glass_ping(784.0, 1.1), 0.045, wet=0.3); place(sn, pluck(220.0, 0.4, 0.6), 0.05, wet=0.15)
for i in range(6): place(sn + 0.1 + 0.12 * i, pluck(440.0 * 2 ** (i / 6.0), 0.35, 0.4), 0.022, pan=-0.3 + 0.12 * i, wet=0.2)
place(T["u1"], glass_ping(659.26, 0.8), 0.03, wet=0.25)
# counter: one ping per identity, pitch rising with the count (pentatonic steps)
pent = [0, 2, 4, 7, 9]
for n, c in enumerate(CNT):
    f = 523.25 * 2 ** ((pent[n % 5] + 12 * (n // 5) * 0.5) / 12.0)
    place(c, glass_ping(min(f, 2400.0), 0.45), 0.024 + 0.0008 * n, pan=0.3 * np.sin(n), wet=0.2)
    place(c, tick(1500.0 + 40 * n), 0.012, wet=0.1)
# quotient / product / triangle phases: soft plucks as each shape is drawn
place(T["u3"] + 0.4, pluck(587.33, 0.5, 0.4), 0.03, wet=0.2); place(T["u6"] + 0.5, pluck(659.26, 0.5, 0.4), 0.03, wet=0.2)
for k, ev in enumerate(EV["tri"]):
    for j, ff in enumerate([(261.63, 329.63, 392.0), (293.66, 369.99, 440.0), (329.63, 415.3, 493.88)][k]): place(ev["t"] + 0.03 * j, pluck(ff, 0.8, 0.5), 0.03, wet=0.25)
    place(ev["t"], svf(0.3, 800.0, 3600.0, 6), 0.03, wet=0.2)
place(T["u10"], glass_ping(987.77, 1.0), 0.04, wet=0.28); place(T["u10"], glass_ping(1318.5, 1.0), 0.032, wet=0.28)
place(T["u11"], glass_ping(1568.0, 1.0), 0.04, wet=0.3); place(T["u11"], pluck(392.0, 0.9, 0.5), 0.035, wet=0.2)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
