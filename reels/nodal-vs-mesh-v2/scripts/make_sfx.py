#!/usr/bin/env python3
"""assets/sfx.wav for "Slide zeta": A-minor groove (0.25 s grid), one hit at t = 0, a rising chime at each mark (0.707, 1, 2), quiz sting, reset swish; loop-safe."""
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
# nodal: each arrow pops (glass ping), its term flies off it (whoosh + pluck on arrival)
for k, tr in enumerate(T["arrow"]):
    if tr > 0.1: place(tr, glass_ping([1318.5, 1174.7, 1046.5, 987.8][k], 0.4), 0.04, pan=-0.4, wet=0.15)
for k, tf in enumerate(T["nfly"]):
    place(tf - 0.04, svf(0.3, 900.0, 3400.0, 10 + k), 0.04, wet=0.12); place(tf + T["fly"], pluck([523.25, 587.33, 659.26, 783.99][k], 0.35), 0.045, pan=-0.3, wet=0.12)
for k, tf in enumerate([T["zero"], T["step"]]):
    place(tf - 0.04, svf(0.3, 900.0, 3800.0, 20 + k), 0.045, wet=0.15); place(tf + T["fly"], glass_ping([880.0, 1046.5][k], 0.6), 0.05, wet=0.2)
place(T["res"] - 0.05, svf(0.4, 900.0, 4600.0, 51), 0.06, wet=0.2)
for j, f in enumerate([880.0, 1108.7, 1318.5, 1760.0]):
    place(T["nland"] + 0.125 * j - 0.5, glass_ping(f, 0.8), 0.06, pan=-0.3 + 0.2 * j, wet=0.2); place(T["nland"] + 0.125 * j - 0.5, pluck(f / 2, 0.5), 0.04, wet=0.12)
# mesh: a lighter whoosh + pluck per term, lower register, a loop-start chime per mesh
for k, tr in enumerate(T["mesh"]):
    if tr > 0.1: place(tr, glass_ping([659.26, 783.99, 880.0][k], 0.5), 0.045, pan=0.4, wet=0.15)
for key, notes in [("m1", [392.0, 440.0, 523.25]), ("m2", [392.0, 440.0, 493.88, 587.33]), ("m3", [440.0, 493.88, 587.33])]:
    for tf, f in zip(T[key], notes):
        place(tf - 0.04, svf(0.25, 800.0, 3000.0, int(tf * 10)), 0.03, wet=0.12); place(tf + T["fly"], pluck(f, 0.35), 0.04, pan=0.3, wet=0.12)
for k, w0 in enumerate(T["w"]):
    place(w0, pluck([392.0, 440.0, 523.25, 587.33, 659.26][k], 0.35), 0.04, pan=0.3, wet=0.12)
place(T["mres"] - 0.05, svf(0.4, 700.0, 4200.0, 52), 0.06, wet=0.2)
for j, f in enumerate([440.0, 554.37, 659.26, 880.0]):
    place(T["mland"] + 0.125 * j - 0.5, glass_ping(f * 2, 0.8), 0.055, pan=0.3 - 0.2 * j, wet=0.2); place(T["mland"] + 0.125 * j - 0.5, pluck(f, 0.5), 0.04, wet=0.12)
place(T["end"] - 0.06, svf(0.4, 900.0, 4200.0, 61), 0.05, wet=0.2)
for j, f in enumerate([523.25, 659.26, 783.99]):
    place(T["end"] + 0.2 + 0.25 * j, pluck(f, 0.5), 0.045, pan=-0.2 + 0.2 * j, wet=0.15)
place(T["verdict"] - 0.06, svf(0.4, 1000.0, 5000.0, 62), 0.06, wet=0.2)
for j, f in enumerate([880.0, 1318.5, 1760.0]):
    place(T["verdict"] + 0.15 * j, glass_ping(f, 0.9), 0.06, pan=-0.2 + 0.2 * j, wet=0.2)
place(T["clear"] + 0.2, svf(0.5, 5200.0, 900.0, 31), 0.04, wet=0.2)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
