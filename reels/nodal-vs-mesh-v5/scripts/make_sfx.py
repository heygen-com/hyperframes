#!/usr/bin/env python3
"""assets/sfx.wav (music bed + sound effects, no voice) for nodal-vs-mesh v3: A-minor groove, a ping / whoosh / pluck for each term, arpeggios when a method lands."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; FLY = T["fly"]; M = T["M"]
place, pluck, glass_ping, hat, svf = S.place, S.pluck, S.glass_ping, S.hat, S.svf_whoosh
OST = [220.0, None, 330.0, None, 261.63, None, 330.0, None, 220.0, None, 392.0, None, 329.63, None, 261.63, None]
for i in range(int(DUR / 0.25)):
    te = i * 0.25
    place(te, hat(0.035, 100 + i % 7), 0.02 * (1.0 if i % 2 == 0 else 0.55), pan=(-0.4 if i % 2 else 0.4), wet=0.05)
    f = OST[i % 16]
    if f: place(te, pluck(f * 2, 0.28, 0.5), 0.03, pan=0.4 * (1 if (i // 2) % 2 else -1), wet=0.12)
place(-0.42, svf(0.42, 700.0, 5000.0, 77), 0.045, wet=0.1)
place(0.03, glass_ping(880.0, 1.0), 0.07, wet=0.2); place(0.03, pluck(440.0, 0.6), 0.04, wet=0.1)
sd = [0]
def fly(tf, notes, pan, gw=0.035, gp=0.04, ping=False):
    sd[0] += 1
    place(tf - 0.04, svf(0.28, 800.0, 3200.0, sd[0]), gw, pan=pan, wet=0.12)
    place(tf + FLY, (glass_ping if ping else pluck)(notes, 0.5 if not ping else 0.6), gp, pan=pan, wet=0.14)
for k, tm in enumerate(T["mAll"]): place(tm, glass_ping([659.26, 783.99, 880.0][k], 0.5), 0.04, pan=-0.3 + 0.3 * k, wet=0.15)
place(T["hook"][0], glass_ping(1046.5, 0.7), 0.05, wet=0.2); place(T["hook"][1], glass_ping(1318.5, 0.7), 0.05, wet=0.2)
for k, m in enumerate(M):
    place(m["start"], glass_ping([659.26, 783.99, 880.0][k], 0.5), 0.04, pan=0.4, wet=0.15)
    fly(m["own"][1], [392.0, 440.0, 440.0][k], 0.3)
    for j, (lit, tf) in enumerate(m["sh"]):
        if (k, j) in [(0, 0), (1, 1)]: fly(tf, 493.88 if j == 0 else 523.25, 0.3)
    fly(m["src"][1], [523.25, 587.33, 587.33][k], 0.3, ping=True)
for k, tr in enumerate(T["w"]): place(tr, pluck([392.0, 440.0, 523.25][k], 0.35), 0.035, pan=0.3, wet=0.12)
for k, tr in enumerate(T["res"]): place(tr + 0.0, pluck([523.25, 587.33, 659.26][k], 0.4), 0.045, pan=0.2 * (k - 1), wet=0.14)
place(T["vtf"][0] - 0.05, svf(0.4, 700.0, 4200.0, 52), 0.05, wet=0.2); place(T["vtf"][1] - 0.05, svf(0.4, 700.0, 4200.0, 53), 0.05, wet=0.2)
for j, f in enumerate([440.0, 554.37, 659.26, 880.0]):
    place(T["mland"] + 0.125 * j, glass_ping(f * 2, 0.8), 0.055, pan=0.3 - 0.2 * j, wet=0.2); place(T["mland"] + 0.125 * j, pluck(f, 0.5), 0.04, wet=0.12)
place(T["nundim"] - 0.1, svf(0.5, 600.0, 4600.0, 40), 0.05, wet=0.2)
for k, tr in enumerate(T["arrow"]): place(tr, glass_ping([1318.5, 1174.7, 1046.5, 987.8][k], 0.4), 0.04, pan=-0.4, wet=0.15)
for k, tf in enumerate(T["nfly"]): fly(tf, [523.25, 587.33, 659.26, 783.99][k], -0.3)
fly(T["zero"], 880.0, -0.2, ping=True); fly(T["step"], 1046.5, -0.2, ping=True)
place(T["nres"] - 0.05, svf(0.4, 900.0, 4600.0, 51), 0.05, wet=0.2)
for j, f in enumerate([880.0, 1108.7, 1318.5, 1760.0]):
    place(T["nland"] + 0.125 * j, glass_ping(f, 0.8), 0.06, pan=-0.3 + 0.2 * j, wet=0.2); place(T["nland"] + 0.125 * j, pluck(f / 2, 0.5), 0.04, wet=0.12)
place(T["same"], glass_ping(1318.5, 0.9), 0.05, wet=0.2)
place(T["end"] - 0.06, svf(0.4, 900.0, 4200.0, 61), 0.05, wet=0.2)
for tc, f in [(T["card1"], 659.26), (T["card2"], 783.99)]: place(tc, pluck(f, 0.5), 0.045, wet=0.15); place(tc, glass_ping(f * 2, 0.6), 0.04, wet=0.2)
place(T["verdict"] - 0.06, svf(0.4, 1000.0, 5000.0, 62), 0.06, wet=0.2)
for j, f in enumerate([880.0, 1318.5, 1760.0]): place(T["verdict"] + 0.15 * j, glass_ping(f, 0.9), 0.06, pan=-0.2 + 0.2 * j, wet=0.2)
place(T["clear"] + 0.2, svf(0.5, 5200.0, 900.0, 31), 0.04, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.024), (330.0, 0.016), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
