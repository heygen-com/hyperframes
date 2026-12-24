#!/usr/bin/env python3
"""assets/sfx.wav for rlc-one-resistor: sound effects only (no voice, no music, no bed). An opening hit at t=0; a rising/falling tonal sweep that follows the knob,
soft ticks every 0.5 s of the sweep; at 8 s the answer lands (snap + ping, then one pluck per curve as it is drawn); a reverse whoosh back to R = 20 ohm."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR
place, pluck, glass_ping, svf, hat, tick = S.place, S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
def snap(t0, f, g=1.0, pan=0.0):
    place(t0, hat(0.03, 3), 0.075 * g, pan=pan, wet=0.1); place(t0, tick(f * 2.0), 0.06 * g, pan=pan, wet=0.15)
    place(t0, glass_ping(f, 0.9), 0.05 * g, pan=pan, wet=0.28); place(t0, pluck(f / 2.0, 0.3, 0.6), 0.04 * g, pan=pan, wet=0.15)
place(0.0, glass_ping(880.0, 1.0), 0.08, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.05, wet=0.15); place(0.0, svf(0.5, 600.0, 4200.0, 3), 0.08, wet=0.25)
place(0.15, svf(T["sweep"] - 0.4, 500.0, 3800.0, 11), 0.075, wet=0.3)            # the knob sweep
for k in range(1, 16):                                                           # a soft tick every 0.5 s of the sweep, pitch rises with R
    t0 = 0.5 * k
    if t0 < T["sweep"] - 0.1: place(t0, tick(900.0 * (1.0 + 0.05 * k)), 0.075, pan=-0.3 + 0.04 * k, wet=0.2)
snap(T["ans"], 1318.5, 1.3); place(T["ans"] + 0.02, glass_ping(659.25, 1.2), 0.05, wet=0.3)
for t0, f, pan in [(8.05, 783.99, -0.25), (8.35, 987.77, 0.0), (8.65, 1174.66, 0.25)]:
    place(t0, svf(0.6, 800.0, 3000.0, int(f)), 0.045, pan=pan, wet=0.25); place(t0 + 0.6, pluck(f, 0.5, 0.6), 0.04, pan=pan, wet=0.2)
place(T["back"] - 0.05, svf(0.6, 4200.0, 700.0, 17), 0.03, wet=0.25)             # back to the first frame
place(DUR - 0.9, svf(0.8, 3800.0, 800.0, 21), 0.006, wet=0.25)
S.finish()
