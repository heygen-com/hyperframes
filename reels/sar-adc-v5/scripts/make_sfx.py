#!/usr/bin/env python3
"""assets/sfx.wav for sar-adc: calm bed + opening hit at t=0; hook: soft counting ticks (left), a pluck per SAR decision (right), a lock chord on the word "eight", rewind whoosh + riser;
body: quiet counting ticks with rising pitch (left), a trial pluck + decision ping per SAR step (keep = high ping, clear = low tick), a stop chime when the count ends, the code/voltage pluck, the final chime."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; TTb = sched["TTb"]; DTb = sched["DTb"]
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
KEEP = [1, 0, 1, 0, 1, 1, 0, 1]
TTh = [round(0.1 + 0.2 * i, 3) for i in range(8)]
def snap(t0, f, g=1.0, pan=0.0):
    place(t0, hat(0.03, 3), 0.07 * g, pan=pan, wet=0.1); place(t0, tick(f * 2.0), 0.055 * g, pan=pan, wet=0.15)
    place(t0, glass_ping(f, 0.9), 0.05 * g, pan=pan, wet=0.28); place(t0, pluck(f / 2.0, 0.3, 0.6), 0.04 * g, pan=pan, wet=0.15)
# t = 0 hit
place(0.0, glass_ping(880.0, 1.0), 0.07, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.045, wet=0.15)
# hook: left counting ticks (every 2nd comparison, 22.5 per second), pitch rising with the count
t = 0.02
while t < T["HR0"]:
    place(t, tick(900.0 + 2400.0 * (t / T["HR0"])), 0.016, pan=-0.45, wet=0.1); t += 1 / 22.5
for i in range(8):                       # right: decisions, keep = ping, clear = soft tick
    d = TTh[i] + 0.1
    if KEEP[i]: place(d, glass_ping(784.0 * (1 + 0.12 * i), 0.5), 0.032, pan=0.4, wet=0.2)
    else: place(d, tick(1100.0 + 60 * i), 0.03, pan=0.4, wet=0.15)
place(T["HLOCK"] - 0.08, svf(0.18, 900.0, 5000.0, 4), 0.04, wet=0.2)
snap(T["HLOCK"], 1568.0, 1.25, pan=0.3); place(T["HLOCK"] + 0.02, glass_ping(784.0, 1.1), 0.04, wet=0.3); place(T["HLOCK"] + 0.02, glass_ping(1175.0, 1.0), 0.03, wet=0.3)
place(T["HR0"], svf(0.42, 5200.0, 500.0, 21), 0.055, wet=0.25)
place(T["HR0"] + 0.05, glass_ping(1568.0, 0.4)[::-1], 0.04, wet=0.2)
k = int(0.85 * S.SR); tt = np.arange(k) / S.SR; fr = np.geomspace(300.0, 1000.0, k); ph = 2 * np.pi * np.cumsum(fr) / S.SR
rise = (np.sin(ph) + 0.3 * np.sin(2 * ph)) * np.sin(np.pi * (tt / 0.85) ** 1.6 * 0.5) ** 2 * np.minimum(1, tt / 0.01); rise[-int(0.03 * S.SR):] *= np.linspace(1, 0, int(0.03 * S.SR))
place(2.2, rise, 0.045, wet=0.3); place(2.3, svf(0.7, 600.0, 4800.0, 31), 0.045, wet=0.25)
# body: left ticks (12 per second, quiet, rising)
t = T["sv"]; n = 0
while t < T["c173"]:
    place(t, tick(800.0 + 1600.0 * ((t - T["sv"]) / (T["c173"] - T["sv"]))), 0.009, pan=-0.45, wet=0.08); t += 1 / 11.5; n += 1
soft = lambda tt, f, g=0.026, pan=0.0: place(tt, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
for i in range(8):
    soft(TTb[i], 523.25 * (1 + 0.1 * i), 0.026, pan=0.35)
    if KEEP[i]: place(DTb[i], glass_ping(880.0 * (1 + 0.1 * i), 0.7), 0.04, pan=0.4, wet=0.25)
    else: place(DTb[i], tick(1000.0), 0.04, pan=0.4, wet=0.15)
soft(T["lc"], 440.0, pan=-0.3); soft(T["rg"], 587.33, pan=0.3)
snap(T["c173"], 1318.5, 1.0)                                  # the count ends, the code is read
place(T["c173"], glass_ping(1568.0, 0.9), 0.035, pan=0.3, wet=0.28)
soft(T["v173"], 659.26); place(T["lg"], glass_ping(987.77, 1.0), 0.04, wet=0.28); place(T["lg"], glass_ping(1318.5, 1.0), 0.03, wet=0.28)
place(DUR - 0.9, svf(0.5, 3800.0, 800.0, 17), 0.022, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
