#!/usr/bin/env python3
"""assets/sfx.wav for nodal-vs-mesh v8: a calm bed under a voice-over. A soft A-minor pad and a sparse, quiet pluck figure (no hi-hats),
one opening hit, and only a few accents that mark the big moments (both landings, the verdict). Per-term sounds are single soft plucks,
no whooshes: anything busy under speech makes a voice-over sound cheap."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR; FLY = T["fly"]; M = T["M"]
place, pluck, glass_ping, svf = S.place, S.pluck, S.glass_ping, S.svf_whoosh
# sparse figure: one note every half second, quiet, alternating sides
FIG = [220.0, 329.63, 261.63, 329.63, 220.0, 392.0, 329.63, 261.63]
for i in range(int(DUR / 0.5)):
    place(i * 0.5, pluck(FIG[i % 8] * 2, 0.45, 0.35), 0.016, pan=0.35 * (1 if i % 2 else -1), wet=0.25)
place(-0.42, svf(0.42, 700.0, 4200.0, 77), 0.035, wet=0.15)
place(0.03, glass_ping(880.0, 1.0), 0.06, wet=0.25); place(0.03, pluck(440.0, 0.7), 0.035, wet=0.15)
soft = lambda tt, f, g=0.022, pan=0.0: place(tt, pluck(f, 0.45, 0.4), g, pan=pan, wet=0.2)
for k, tm in enumerate([T["hookM"], T["hookN"]]): place(tm, glass_ping([1046.5, 1318.5][k], 0.7), 0.035, wet=0.25)
seen = set()
for k, m in enumerate(M):
    soft(m["own"][1] + FLY, [392.0, 440.0, 493.88][k], pan=0.25)
    for lit, tf in m["sh"]:
        if tf not in seen: seen.add(tf); soft(tf + FLY, 523.25, pan=0.25)
    soft(m["src"][1] + FLY, [587.33, 659.26, 783.99][k], 0.026, pan=0.25)
for k, tr in enumerate(T["res"]): soft(tr + FLY, [523.25, 587.33, 659.26][k], 0.024)
for j, f in enumerate([440.0, 554.37, 659.26, 880.0]):
    place(T["mland"] + 0.1 * j, glass_ping(f * 2, 0.9), 0.04, pan=0.3 - 0.2 * j, wet=0.25)
place(T["nundim"] - 0.15, svf(0.45, 600.0, 3800.0, 40), 0.03, wet=0.25)
for k, tf in enumerate(T["nfly"]): soft(tf + FLY, [523.25, 587.33, 659.26, 783.99][k], pan=-0.25)
soft(T["zero"] + FLY, 880.0, 0.026, -0.2); soft(T["step"] + FLY, 1046.5, 0.024, -0.2)
for j, f in enumerate([880.0, 1108.7, 1318.5, 1760.0]):
    place(T["nland"] + 0.1 * j, glass_ping(f, 0.9), 0.045, pan=-0.3 + 0.2 * j, wet=0.25)
soft(T["cardIn"], 659.26, 0.026); soft(T["cardIn"] + 0.3, 783.99, 0.026)
for j, f in enumerate([880.0, 1318.5, 1760.0]): place(T["verdict"] + 0.12 * j, glass_ping(f, 1.0), 0.05, pan=-0.2 + 0.2 * j, wet=0.25)
place(T["clear"] + 0.2, svf(0.5, 4200.0, 900.0, 31), 0.03, wet=0.25)
pad = np.zeros(S.n)
for f0, amp in [(165.0, 0.03), (220.0, 0.026), (330.0, 0.017), (440.0, 0.008)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * S.t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * S.t)
S.dry[0] += pad * 0.95; S.dry[1] += pad * 1.05; S.send += pad * 0.15
S.finish()
