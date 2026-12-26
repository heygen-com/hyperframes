#!/usr/bin/env python3
"""assets/sfx.wav for lp-order: SFX only (no voice, no music). Hit at t=0, a soft tick every 0.5 s while the knob moves, a rising whistle,
a riser and the answer hit at 8 s, pulses under the hold, a descending sweep + ticks for the return, nothing loud at the end."""
import json, pathlib, sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "_liquid"))
import numpy as np
import sfx_lib as S
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
S.init(sched["dur"], root)
T = sched["T"]; DUR = S.DUR
_pl = S.place; place = lambda t0, sig, g=1.0, **k: _pl(t0, sig, g * 1.4, **k)
pluck, glass_ping, svf, hat, tick = S.pluck, S.glass_ping, S.svf_whoosh, S.hat, S.tick
def snap(t0, f, g=1.0, pan=0.0):
    place(t0, hat(0.03, 3), 0.075 * g, pan=pan, wet=0.1); place(t0, tick(f * 2.0), 0.06 * g, pan=pan, wet=0.15)
    place(t0, glass_ping(f, 0.9), 0.05 * g, pan=pan, wet=0.28); place(t0, pluck(f / 2.0, 0.3, 0.6), 0.04 * g, pan=pan, wet=0.15)
place(0.0, glass_ping(880.0, 1.0), 0.08, wet=0.25); place(0.0, pluck(440.0, 0.7), 0.05, wet=0.15); place(0.0, svf(0.5, 600.0, 4200.0, 3), 0.08, wet=0.25)
for k in range(1, 14):                                                           # a soft tick every 0.5 s while the knob moves
    t0 = 0.5 * k + 0.25
    if t0 < T["s1"]: place(t0, tick(900.0 + 40.0 * k), 0.07, pan=-0.3 + 0.05 * k, wet=0.2)
# the knob: a rising whistle that follows the duty
place(0.3, svf(T["s1"] - T["s0"], 500.0, 3800.0, 9), 0.07, wet=0.3)
for k in (1, 2, 3):                                                       # a glass ping each time the order steps up
    tk = T["s0"] + (T["s1"] - T["s0"]) * float(np.arccos(1 - 2 * ((k - 0.5) / 3))) / np.pi
    place(tk, glass_ping(660.0 * (1.25 ** (k - 1)), 0.5), 0.05, wet=0.25); place(tk, pluck(330.0 * (1.25 ** (k - 1)), 0.3, 0.8), 0.04, wet=0.2)
place(7.15, svf(0.85, 400.0, 3200.0, 5), 0.03, wet=0.25)
snap(T["ans"], 1318.5, 0.85); place(T["ans"] + 0.02, glass_ping(659.25, 1.2), 0.035, wet=0.3)
for k, t0 in enumerate([8.6, 9.0, 9.4, 9.75]): place(t0, tick(1500.0 - 100.0 * k), 0.04, pan=0.2 - 0.12 * k, wet=0.25)
place(T["ret0"], svf(T["ret1"] - T["ret0"], 3800.0, 600.0, 17), 0.07, wet=0.3)
for k in range(1, 4): place(T["ret0"] + 0.5 * k, tick(1500.0 - 120.0 * k), 0.06, pan=0.3 - 0.15 * k, wet=0.2)
place(T["ret1"] - 0.25, pluck(440.0, 0.4, 0.5), 0.02, wet=0.15)
S.finish()
