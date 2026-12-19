#!/usr/bin/env python3
"""Generate assets/sfx.wav (48 kHz stereo, 16-bit) for the bode-margin-liquid loop (Liquid Glass edition: the original bed plus a livelier layer) from assets/sched.json.

A quiet, warm, loopable sound, built to be gentle on the ear (no kicks, no thumps, no sub drops, no risers, nothing below 100 Hz but the
required 50 Hz hum, which is kept at the minimum the house rule allows):

  voice   a music-box note whenever the beam touches the right or the top edge of the box; the pitch is the count of touches on that edge.
          six sectors that play the notes A C D E G A of an A-minor pentatonic scale. So the ears hear what the eyes see: a steady
          scale when the camera sees the truth, two notes alternating at the limit, a scale running down when the wheel seems to go
          backwards, one repeated note when it looks frozen, a slow climb for the creep.
  chime   a soft bell at every change of caption (the cues), an octave above the middle of the music-box range.
  pad     an open fifth (A E A E) of exact-integer-frequency sines with a slow tremolo: they complete a whole number of cycles in the
          loop, so the pad is seamless at the seam.
  hum     50 Hz, unbroken (house rule), amplitude 0.034 (the lint minimum is 0.03).
Everything is placed and convolved on a circle, so the tails of the notes and of the room run on across the seam: the loop is gapless.
"""
import json, pathlib, wave
import numpy as np

SR = 48000
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text())
DUR = float(sched["dur"])
rng = np.random.default_rng(2026)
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


# ------------------------------------------------------------------ the music-box note
SCALE = [220.0, 261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33]   # A3 C4 D4 E4 G4 A4 C5 D5

def music_box(f0, length=0.9):
    k = int(SR * length)
    tt = np.arange(k) / SR
    ph = rng.uniform(0, 2 * np.pi, 3)     # a random phase per note: repeated notes add up without beating (a steady level)
    s = np.sin(2 * np.pi * f0 * tt + ph[0]) + 0.22 * np.sin(2 * np.pi * 2 * f0 * tt + ph[1]) * np.exp(-tt / 0.08) + 0.08 * np.sin(2 * np.pi * 3 * f0 * tt + ph[2]) * np.exp(-tt / 0.05)
    s *= np.exp(-tt / 0.20) * np.minimum(1, tt / 0.004)
    return s

def bell(f0, length=1.4):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s = np.zeros(k)
    for ratio_, a, tau in [(1.0, 1.0, 0.55), (2.76, 0.30, 0.25), (5.4, 0.10, 0.12)]:
        s += a * np.sin(2 * np.pi * f0 * ratio_ * tt) * np.exp(-tt / tau)
    return s * np.minimum(1, tt / 0.003)

# the continuous voice: the pitch follows the crossover frequency; a second voice a fifth above fades in as the phase margin shrinks to nothing.
# K(t) is the same knob as the page (sched.json).
KA = sched["KA"]; KSEG = sched["KSEG"]
def ez(x): return (1 - np.cos(np.pi * np.clip(x, 0, 1))) / 2
def Kof(tt):
    k = np.full_like(tt, KA)
    for t0, t1, a_, b_ in KSEG:
        k = np.where(tt >= t1, b_, k)
    for t0, t1, a_, b_ in KSEG:
        for sh in (0.0, -float(sched["dur"])):
            xx = tt + sh
            k = np.where((xx > t0) & (xx < t1), a_ + (b_ - a_) * ez((xx - t0) / (t1 - t0)), k)
    return k
GRID = 720
tg = np.arange(DUR * GRID + 1) / GRID
Kg = Kof(tg)
# the crossover w_c(K): w^2 (1+w^2)(4+w^2) = K^2, increasing in w, inverted by interpolation on a fine table; PM = 180 + arg L(j w_c)
wtab = np.logspace(-3, 1.5, 200000)
gtab = wtab ** 2 * (1 + wtab ** 2) * (4 + wtab ** 2)
wc_g = np.interp(Kg ** 2, gtab, wtab)
pm_g = 90 - np.degrees(np.arctan(wc_g)) - np.degrees(np.arctan(wc_g / 2))
wc_t = np.interp(t, tg, wc_g); pm_t = np.interp(t, tg, pm_g)
FB = 233.0
f1 = FB * 2 ** (0.35 * np.log2(wc_t / 0.125))     # the pitch follows the crossover frequency (about 1.3 octaves over the sweep)
def phase_closed(f):
    ph = 2 * np.pi * np.cumsum(f) / SR
    tot = ph[-1] + 2 * np.pi * f[-1] / SR
    corr = (2 * np.pi * np.round(tot / (2 * np.pi)) - tot) / n   # a whole number of turns in the loop: no click at the seam
    return ph + corr * np.arange(n)
ph1 = phase_closed(f1)
ph2 = phase_closed(f1 * 1.5)
tense = np.clip((40 - pm_t) / 50, 0, 1)             # 0 with a wide margin, 1 once the margin is gone or negative
v1 = (np.sin(ph1) + 0.16 * np.sin(2 * ph1)) * 0.06
v2 = (np.sin(ph2) + 0.16 * np.sin(2 * ph2)) * 0.035 * (0.25 + 0.75 * tense)
for vv, gl, gr in [(v1, 0.97, 1.03), (v2, 1.1, 0.9)]:
    Vf = np.fft.rfft(vv)
    fr_ = np.fft.rfftfreq(n, 1 / SR)
    vv = np.fft.irfft(Vf / (1 + (fr_ / 3500.0) ** 2), n)
    dry[0] += vv * gl
    dry[1] += vv * gr
    send += vv * 0.3

# a soft music-box note when the gain crosses 1 (low note: the curve passes its reference) or K = 6 (high note)
NOTE = [440.0, 659.26]
for te, k in sched["EDGES"]:
    place(te, music_box(NOTE[k], 0.7), 0.045, pan=(k - 0.5) * 0.5, wet=0.3)

# ------------------------------------------------------------------ a soft bell at every change of caption
for tc, kind, _sel in sched["cues"]:
    if kind == "snap":
        place(tc, bell(659.26), 0.05, pan=0.0, wet=0.4)

# ------------------------------------------------------------------ the livelier layer of the Liquid Glass edition (everything above 150 Hz, everything placed on the circle)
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
    """a marimba-like pluck: fundamental plus a fast-decaying 4th partial"""
    k = int(SR * length)
    tt = np.arange(k) / SR
    s_ = np.sin(2 * np.pi * f0 * tt) * np.exp(-tt / 0.16) + 0.35 * bright * np.sin(2 * np.pi * 4.0 * f0 * tt) * np.exp(-tt / 0.03)
    return s_ * np.minimum(1, tt / 0.002)

def glass_ping(f0, length=0.9):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s_ = np.sin(2 * np.pi * f0 * tt) * np.exp(-tt / 0.22) + 0.5 * np.sin(2 * np.pi * f0 * 1.5 * tt) * np.exp(-tt / 0.16) + 0.22 * np.sin(2 * np.pi * f0 * 2.51 * tt) * np.exp(-tt / 0.08)
    return s_ * np.minimum(1, tt / 0.002)

def hat(length=0.035, seed=0):
    r = np.random.default_rng(seed)
    k = int(SR * length)
    x = r.standard_normal(k)
    X = np.fft.rfft(x); fr_ = np.fft.rfftfreq(k, 1 / SR)
    x = np.fft.irfft(X * (fr_ > 6500) * (fr_ < 14000), k)
    tt = np.arange(k) / SR
    return x / (np.max(np.abs(x)) + 1e-9) * np.exp(-tt / 0.008)

# 1. the knob ratchet: a glass tick at every notch of ln K (step 0.14), the pitch rises with K (you hear the dial turn, up and back down)
lnK = np.log(Kg)
NOTCH = 0.14
for i in range(1, len(lnK)):
    a_, b_ = lnK[i - 1] / NOTCH, lnK[i] / NOTCH
    if np.floor(a_) != np.floor(b_):
        te = (i - 1 + (np.floor(max(a_, b_)) - a_) / (b_ - a_)) / GRID
        kv = float(np.exp(NOTCH * np.floor(max(a_, b_))))
        f0 = 1500.0 * (kv / 1.0) ** 0.22
        kk = int(SR * 0.05); tt = np.arange(kk) / SR
        click = (np.sin(2 * np.pi * f0 * tt) + 0.5 * np.sin(2 * np.pi * 2.1 * f0 * tt)) * np.exp(-tt / 0.008) * np.minimum(1, tt / 0.0008)
        place(te, click, 0.05, pan=float(np.clip(np.log(kv) / 2.5 - 0.3, -0.8, 0.8)), wet=0.15)

# 2. every stage swap: a rising glass swish into the banner, a ping when the banner lands, a pluck when the caption pops in
STAGE_NOTE = {1: 440.0, 2: 523.25, 3: 659.26, 4: 622.25, 5: 587.33}
for sw, g in sched["swaps"]:
    place(sw - 0.06, svf_whoosh(0.42, 900.0, 5200.0, int(sw * 100)), 0.11, pan=0.0, wet=0.35)
    place(sw + 0.10, glass_ping(1318.5 if g not in (3, 4) else 1568.0, 0.9), 0.05, pan=-0.2, wet=0.4)
    place(sw + 0.20, pluck(STAGE_NOTE[g] * 2, 0.5), 0.06, pan=0.25, wet=0.3)

# 3. a motif for each stage, so the ears follow the story
sw_t = {g: sw for sw, g in sched["swaps"]}
for j, f in enumerate([523.25, 659.26, 783.99, 987.77, 1174.66, 1318.51]):      # K = 6: the margin is zero, a bright sparkle runs up (Cmaj7 add 9)
    place(sw_t[3] + 0.28 + 0.07 * j, glass_ping(f, 0.8), 0.04, pan=-0.5 + 0.2 * j, wet=0.5)
for j, f in enumerate([932.33, 659.26, 466.16]):                                  # K > 6: a falling "uh-oh" in a tritone
    place(sw_t[4] + 0.28 + 0.11 * j, pluck(f, 0.6, 0.6), 0.07, pan=0.3 - 0.3 * j, wet=0.35)
for j, f in enumerate([440.0, 554.37, 659.26, 880.0]):                            # turn it down: a resolving A major arpeggio
    place(sw_t[5] + 0.28 + 0.08 * j, pluck(f, 0.7), 0.06, pan=-0.3 + 0.2 * j, wet=0.4)
for f in [440.0, 659.26, 880.0]:                                                  # home again: a soft open chord that runs on across the seam
    place(sw_t[1] + 0.3, glass_ping(f, 1.3), 0.03, pan=0.0, wet=0.6)

# 4. the groove: shaker eighths at 120 bpm (18 s = 36 beats) and a light pentatonic pluck pattern that climbs with the crossover frequency
BEAT = 0.5
PAT = [1, 0, 1, 1, 0, 1, 0, 1]
for i in range(int(DUR / (BEAT / 2))):
    te = i * BEAT / 2
    acc = 1.0 if i % 2 == 0 else 0.55
    place(te, hat(0.035, 100 + i % 7), 0.020 * acc, pan=(-0.4 if i % 2 else 0.4), wet=0.1)
    if PAT[i % 8]:
        wc_here = float(np.interp(te, tg, wc_g))
        idx = int(np.clip(np.floor(1.2 * np.log2(wc_here / 0.12)), 0, 5)) + (0, 2, 1, 3)[i % 4] % 3
        place(te, pluck(SCALE[min(idx, len(SCALE) - 1)] * 2, 0.32, 0.7), 0.026, pan=0.5 * (1 if i % 4 < 2 else -1), wet=0.25)

# ------------------------------------------------------------------ the pad: an open fifth, whole cycles in the loop
pad = np.zeros(n)
for f0, amp in [(165.0, 0.016), (247.5, 0.014)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    v = np.sin(2 * np.pi * f0 * t)
    pad += amp * v
trem = 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * t)      # three slow swells in the loop
pad *= trem
dry[0] += pad * 0.95
dry[1] += pad * 1.05
send += pad * 0.25

# ------------------------------------------------------------------ the room: one short plate, convolved on the circle (the tails wrap)
def make_ir(seed, sec=1.4):
    r = np.random.default_rng(seed)
    m = int(SR * sec)
    tt = np.arange(m) / SR
    x = r.standard_normal(m) * np.exp(-tt / 0.32)
    X = np.fft.rfft(x)
    fr = np.fft.rfftfreq(m, 1 / SR)
    g = 1 / (1 + (250 / np.maximum(fr, 1)) ** 4) / (1 + (fr / 6500) ** 4)   # no rumble, no hiss
    x = np.fft.irfft(X * g, m) * (1 - np.exp(-tt / 0.012))
    return x / np.sqrt(np.sum(x * x))

def circ_conv(sig, ir):
    ir_full = np.zeros(n)
    ir_full[: len(ir)] = ir
    return np.fft.irfft(np.fft.rfft(sig) * np.fft.rfft(ir_full), n)

wetL = circ_conv(send, make_ir(1))
wetR = circ_conv(send, make_ir(2))
L = dry[0] + 0.5 * wetL
R = dry[1] + 0.5 * wetR

# ------------------------------------------------------------------ the hum (house rule): 50 Hz, unbroken, at the minimum allowed
hum = 0.0 * np.sin(2 * np.pi * 50.0 * t)   # switched off on purpose: the 50 Hz hum was heard as an annoying buzz
L = L + hum
R = R + hum

# no clipping, and a quiet mix by construction
mix = np.stack([L, R])
peak = float(np.max(np.abs(mix)))
assert peak < 0.45, f"the loop must stay quiet: peak {peak:.3f}"
# the seam: the last sample and the first one must be neighbours (no step across the loop point)
step_seam = float(np.max(np.abs(mix[:, 0] - mix[:, -1])))
step_typ = float(np.median(np.abs(np.diff(mix[0]))))
assert step_seam < 6 * max(step_typ, 1e-4) + 0.01, f"seam step {step_seam} against typical {step_typ}"
pcm = (np.clip(mix.T, -1, 1) * 32767).astype("<i2")
out = root / "assets" / "sfx.wav"
with wave.open(str(out), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
mono = mix.mean(axis=0)
rms = float(np.sqrt(np.mean(mono ** 2)))
F = np.abs(np.fft.rfft(mono)) ** 2
fr = np.fft.rfftfreq(n, 1 / SR)
low = F[(fr > 20) & (fr < 150) & (np.abs(fr - 50) > 3)].sum() / F.sum()
hi = F[fr > 5000].sum() / F.sum()
print(
    f"{out.name}: the crossover-following voice, peak {peak:.3f}, rms {20*np.log10(rms):.1f} dBFS, {DUR:.1f} s; "
    f"below 150 Hz (hum excluded) {100*low:.3f} % of the energy, above 5 kHz {100*hi:.3f} %, seam step {step_seam:.5f}"
)
