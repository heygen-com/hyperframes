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
# equations being written: a soft tick at each line start (nodal lane high, mesh lane lower)
for tr in [T["n1"][0], T["n2"][0], T["n3"][0]]:
    if tr > 0.1: place(tr, glass_ping(1318.5, 0.25), 0.03, pan=-0.4, wet=0.15)
for k, (a0, a1) in enumerate(T["m"]):
    place(a1 - 0.05, svf(0.25, 900.0, 3000.0, 20 + k), 0.03, wet=0.12); place(a1, glass_ping([659.26, 783.99, 880.0][k], 0.5), 0.05, pan=0.4, wet=0.15)
for k, w0 in enumerate(T["w"]):
    place(w0, pluck([392.0, 440.0, 523.25, 587.33, 659.26][k], 0.35), 0.04, pan=0.3, wet=0.12)
# nodal lands first: a bright rising arpeggio
place(T["nland"] - 0.1, svf(0.4, 900.0, 4600.0, 51), 0.06, wet=0.2)
for j, f in enumerate([880.0, 1108.7, 1318.5, 1760.0]):
    place(T["nland"] + 0.125 * j, glass_ping(f, 0.8), 0.06, pan=-0.3 + 0.2 * j, wet=0.2); place(T["nland"] + 0.125 * j, pluck(f / 2, 0.5), 0.04, wet=0.12)
# mesh lands on the same value: the same arpeggio, one octave lower
place(T["mland"] - 0.1, svf(0.4, 700.0, 4200.0, 52), 0.06, wet=0.2)
for j, f in enumerate([440.0, 554.37, 659.26, 880.0]):
    place(T["mland"] + 0.125 * j, glass_ping(f * 2, 0.8), 0.055, pan=0.3 - 0.2 * j, wet=0.2); place(T["mland"] + 0.125 * j, pluck(f, 0.5), 0.04, wet=0.12)
# end card and verdict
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
