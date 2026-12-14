#!/usr/bin/env python3
"""Generate assets/sfx.wav (48 kHz stereo, 16-bit) for the block-vs-mason loop from assets/sched.json.

A lively but clean Liquid Glass sound (nothing below 150 Hz, no kicks, no thumps, no sub drops), placed on the circle so the loop is gapless:
  bed      an open-fifth pad (whole cycles in the loop, slow tremolo) and a light groove: shaker eighths at 120 bpm (18 s = 36 beats) with a
           pentatonic pluck pattern that rises as the film goes on
  swaps    at every caption swap: a rising glass swish, a ping when the banner lands, a pluck when the caption pops in
  morph    the diagram turning into the graph: a rising shimmer and one little note per block that collapses into an edge label
  split    a swish to the left and to the right as the panel splits into two lanes
  lanes    the left lane (block diagram) plays marimba plucks, the right lane (Mason) glass pings, each one note higher at every step, panned to its side
  landing  a sparkle run on the side of the lane that lands, a bright chord when both have landed
  merge    a falling swish as the lanes merge, and a rising run of ticks as the value chips come back
"""
import json, pathlib, wave
import numpy as np

SR = 48000
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
DUR = float(sched["dur"])
T = sched["T"]
rng = np.random.default_rng(2027)
n = int(round(SR * DUR))
t = np.arange(n) / SR
dry = np.zeros((2, n))
send = np.zeros(n)

def place(t0, sig, gain=1.0, pan=0.0, wet=0.2):
    """add a sound at t0 seconds, wrapping round the end of the loop"""
    i = int(round(t0 * SR)) % n
    idx = (np.arange(len(sig)) + i) % n
    s = sig * gain
    l = np.cos((pan + 1) * np.pi / 4)
    r = np.sin((pan + 1) * np.pi / 4)
    np.add.at(dry[0], idx, s * l * 1.414)
    np.add.at(dry[1], idx, s * r * 1.414)
    np.add.at(send, idx, s * wet)

# ------------------------------------------------------------------ voices
SCALE = [220.0, 261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33, 659.26, 783.99]   # A minor pentatonic, A3 .. G5

def svf_whoosh(length, f_a, f_b, seed, q=0.22):
    """band-pass swept noise (state-variable filter): a glassy swish whose centre slides f_a -> f_b"""
    r = np.random.default_rng(seed)
    k = int(SR * length)
    x = r.standard_normal(k)
    ff = np.geomspace(f_a, f_b, k)
    g = 2 * np.sin(np.pi * ff / SR)
    low = band = 0.0
    out = np.empty(k)
    for i in range(k):
        low += g[i] * band
        high = x[i] - low - q * band
        band += g[i] * high
        out[i] = band
    tt = np.arange(k) / SR
    env = np.sin(np.pi * np.clip(tt / length, 0, 1)) ** 2
    out *= env
    return out / (np.max(np.abs(out)) + 1e-9)

def pluck(f0, length=0.5, bright=1.0):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s_ = np.sin(2 * np.pi * f0 * tt) * np.exp(-tt / 0.16) + 0.35 * bright * np.sin(2 * np.pi * 4.0 * f0 * tt) * np.exp(-tt / 0.03)
    return s_ * np.minimum(1, tt / 0.002)

def glass_ping(f0, length=0.9):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s_ = np.sin(2 * np.pi * f0 * tt) * np.exp(-tt / 0.22) + 0.35 * np.sin(2 * np.pi * f0 * 2.0 * tt) * np.exp(-tt / 0.14) + 0.12 * np.sin(2 * np.pi * f0 * 3.0 * tt) * np.exp(-tt / 0.07)
    return s_ * np.minimum(1, tt / 0.002)

def bell(f0, length=1.4):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s_ = np.zeros(k)
    for ratio_, a, tau in [(1.0, 1.0, 0.55), (2.0, 0.30, 0.25), (3.0, 0.10, 0.12)]:
        s_ += a * np.sin(2 * np.pi * f0 * ratio_ * tt) * np.exp(-tt / tau)
    return s_ * np.minimum(1, tt / 0.003)

def hat(length=0.035, seed=0):
    r = np.random.default_rng(seed)
    k = int(SR * length)
    x = r.standard_normal(k)
    X = np.fft.rfft(x); fr_ = np.fft.rfftfreq(k, 1 / SR)
    x = np.fft.irfft(X * (fr_ > 6500) * (fr_ < 14000), k)
    tt = np.arange(k) / SR
    return x / (np.max(np.abs(x)) + 1e-9) * np.exp(-tt / 0.008)

def tick(f0):
    k = int(SR * 0.05); tt = np.arange(k) / SR
    return (np.sin(2 * np.pi * f0 * tt) + 0.5 * np.sin(2 * np.pi * 2.1 * f0 * tt)) * np.exp(-tt / 0.008) * np.minimum(1, tt / 0.0008)

# ------------------------------------------------------------------ the groove: shaker eighths and a light pluck pattern that climbs through the film
BEAT = 0.5
OST = [220.0, None, 330.0, None, 261.63, None, 330.0, None, 220.0, None, 392.0, None, 329.63, None, 261.63, None]  # A E C E / A G E C  (A minor), one note every 0.25 s on the grid
for i in range(int(DUR / (BEAT / 2))):
    te = i * BEAT / 2
    acc = 1.0 if i % 2 == 0 else 0.55
    place(te, hat(0.035, 100 + i % 7), 0.026 * acc, pan=(-0.4 if i % 2 else 0.4), wet=0.05)
    f_ = OST[i % 16]
    if f_:
        place(te, pluck(f_ * 2, 0.28, 0.5), 0.038, pan=0.4 * (1 if (i // 2) % 2 else -1), wet=0.12)

# ------------------------------------------------------------------ the opening hit: a short rising swish that lands on t = 0 (it wraps from the end of the loop), then one glass ping + pluck on A
place(-0.42, svf_whoosh(0.42, 700.0, 5000.0, 77), 0.045, pan=0.0, wet=0.1)
place(0.03, glass_ping(880.0, 1.0), 0.07, pan=0.0, wet=0.2)
place(0.03, pluck(440.0, 0.6), 0.04, pan=0.0, wet=0.1)

# ------------------------------------------------------------------ the swaps (the cues): swish, ping, pluck
STAGE_NOTE = {1: 440.0, 2: 523.25, 3: 659.26, 4: 880.0}
for sw, g in sched["swaps"]:
    place(sw - 0.06, svf_whoosh(0.4, 900.0, 4200.0, int(sw * 100)), 0.07, pan=0.0, wet=0.2)
    place(sw + 0.10, pluck(STAGE_NOTE[g], 0.5), 0.05, pan=0.0, wet=0.15)
    place(sw + 0.10, glass_ping(STAGE_NOTE[g] * 2, 0.7), 0.03, pan=0.2, wet=0.2)

# ------------------------------------------------------------------ the morph: a rising shimmer, and a note for every block that turns into a branch label
m0, m1 = T["morph"]
place(m0 - 0.05, svf_whoosh(m1 - m0 + 0.3, 700.0, 6000.0, 11, q=0.3), 0.06, pan=0.0, wet=0.25)
for j, f in enumerate([440.0, 523.25, 659.26, 880.0, 1046.5, 1318.5]):
    place(m0 + 0.75 + 0.25 * j, glass_ping(f, 0.7), 0.02, pan=-0.5 + 0.2 * j, wet=0.25)  # an A-minor arpeggio on the grid

# ------------------------------------------------------------------ the split: one swish to each side
s0, s1 = T["split"]
place(s0 - 0.05, svf_whoosh(0.6, 5200.0, 900.0, 21), 0.06, pan=-0.7, wet=0.2)
place(s0 - 0.05, svf_whoosh(0.6, 5200.0, 900.0, 22), 0.06, pan=0.7, wet=0.2)
place(s1 - 0.1, pluck(880.0, 0.5), 0.04, pan=-0.5, wet=0.15)

# ------------------------------------------------------------------ the lanes: left = marimba plucks, right = glass pings, one note higher at every step
NOTES_A = [440.0, 523.25, 659.26]
NOTES_B = [440.0, 523.25, 659.26, 880.0]
for ts, f in zip(T["stepsA"], NOTES_A):
    place(ts + 0.02, pluck(f * 2, 0.6), 0.07, pan=-0.65, wet=0.15)
for ts, f in zip(T["stepsB"], NOTES_B):
    place(ts + 0.02, glass_ping(f * 2, 0.8), 0.05, pan=0.65, wet=0.2)

# ------------------------------------------------------------------ the landings: a sparkle run on the side that lands, a bright chord when both have landed
for j, f in enumerate([880.0, 1046.5, 1318.5, 1760.0]):
    place(T["landA"] + 0.125 * j, glass_ping(f, 0.9), 0.02, pan=-0.6, wet=0.2)
for j, f in enumerate([880.0, 1046.5, 1318.5, 1760.0]):
    place(T["landB"] + 0.125 * j, glass_ping(f, 0.9), 0.02, pan=0.6, wet=0.2)
land4 = sched["swaps"][2][0]
for f in [440.0, 523.25, 659.26, 880.0]:
    place(land4 + 0.05, pluck(f, 1.0), 0.018, pan=0.0, wet=0.15)  # A minor chord

# ------------------------------------------------------------------ the merge: a falling swish, then a rising run of ticks as the value chips come back, and the question pill
g0, g1 = T["merge"]
place(g0 - 0.05, svf_whoosh(0.9, 6000.0, 800.0, 31), 0.05, pan=0.0, wet=0.2)
for j, f in enumerate([440.0, 523.25, 659.26, 880.0, 1046.5]):
    place(T["chipsIn"] + 0.125 * j + 0.05, pluck(f, 0.35, 0.6), 0.035, pan=-0.6 + 0.3 * j, wet=0.15)

# ------------------------------------------------------------------ the pad: an open fifth, whole cycles in the loop
pad = np.zeros(n)
for f0, amp in [(165.0, 0.036), (220.0, 0.028), (330.0, 0.019), (440.0, 0.010)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * t)
dry[0] += pad * 0.95
dry[1] += pad * 1.05
send += pad * 0.15

# ------------------------------------------------------------------ the room: one short plate, convolved on the circle (the tails wrap)
def make_ir(seed, sec=1.4):
    r = np.random.default_rng(seed)
    m = int(SR * sec)
    tt = np.arange(m) / SR
    x = r.standard_normal(m) * np.exp(-tt / 0.32)
    X = np.fft.rfft(x)
    fr = np.fft.rfftfreq(m, 1 / SR)
    g = 1 / (1 + (250 / np.maximum(fr, 1)) ** 4) / (1 + (fr / 6500) ** 4)
    x = np.fft.irfft(X * g, m) * (1 - np.exp(-tt / 0.012))
    return x / np.sqrt(np.sum(x * x))

def circ_conv(sig, ir):
    ir_full = np.zeros(n)
    ir_full[: len(ir)] = ir
    return np.fft.irfft(np.fft.rfft(sig) * np.fft.rfft(ir_full), n)

L = dry[0] + 0.35 * circ_conv(send, make_ir(1))
R = dry[1] + 0.35 * circ_conv(send, make_ir(2))
mix = np.stack([L, R])
peak = float(np.max(np.abs(mix)))
assert peak < 0.45, f"the loop must stay below 0.45: peak {peak:.3f}"
step_seam = float(np.max(np.abs(mix[:, 0] - mix[:, -1])))
step_typ = float(np.median(np.abs(np.diff(mix[0]))))
assert step_seam < 6 * max(step_typ, 1e-4) + 0.01, f"seam step {step_seam} against typical {step_typ}"
pcm = (np.clip(mix.T, -1, 1) * 32767).astype("<i2")
out = root / "assets" / "sfx.wav"
with wave.open(str(out), "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
mono = mix.mean(axis=0)
rms = float(np.sqrt(np.mean(mono ** 2)))
F = np.abs(np.fft.rfft(mono)) ** 2
fr = np.fft.rfftfreq(n, 1 / SR)
low = F[(fr > 20) & (fr < 150)].sum() / F.sum()
print(f"{out.name}: peak {peak:.3f}, rms {20*np.log10(rms):.1f} dBFS, {DUR:.1f} s; below 150 Hz {100*low:.3f} % of the energy, seam step {step_seam:.5f}")
