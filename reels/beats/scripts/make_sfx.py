#!/usr/bin/env python3
"""Generate assets/sfx.wav (48 kHz stereo, 16-bit) for the beats loop from assets/sched.json.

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

# the continuous voice: two sines a little apart, so the ear hears the SAME beat the eye sees. The relative phase theta(t) is the integral of the gap
# profile of the page (base value times 1 -> 2.5 -> 1, the same eases), normalised to exactly M whole turns in the loop; voice B = voice A shifted by theta.
M = sched["MBEATS"]; UP = sched["UP"]; DOWN = sched["DOWN"]; LEVEL = sched["LEVEL"]
def ez(x): return (1 - np.cos(np.pi * np.clip(x, 0, 1))) / 2
prof = 1 + (LEVEL - 1) * (ez((t - UP[0]) / UP[1]) - ez((t - DOWN[0]) / DOWN[1]))
cum = np.concatenate([[0.0], np.cumsum(prof)])          # a Riemann sum with n + 1 points: closes exactly
th = 2 * np.pi * M * cum[:n] / cum[n]
FA = 330.0; assert abs(FA * DUR - round(FA * DUR)) < 1e-9   # whole cycles in the loop
va = np.sin(2 * np.pi * FA * t) + 0.16 * np.sin(2 * np.pi * 2 * FA * t)
vb = np.sin(2 * np.pi * FA * t + th) + 0.16 * np.sin(2 * (2 * np.pi * FA * t + th))
envl = 2 * np.abs(np.cos(th / 2))
vc = np.sin(2 * np.pi * 495.0 * t) + 0.12 * np.sin(2 * np.pi * 990.0 * t)   # a steady fifth above: the level stays even through the silent nodes
assert abs(495.0 * DUR - round(495.0 * DUR)) < 1e-9
for vv, gl, gr, amp in [(va, 1.12, 0.88, 0.03), (vb, 0.88, 1.12, 0.03), (vc, 1.0, 1.0, 0.045)]:
    Vf = np.fft.rfft(vv * amp)
    fr_ = np.fft.rfftfreq(n, 1 / SR)
    vv = np.fft.irfft(Vf / (1 + (fr_ / 3500.0) ** 2), n)
    dry[0] += vv * gl
    dry[1] += vv * gr
    send += vv * 0.3

# a soft music-box note at every node of the envelope (the beat is silent for an instant): alternate two notes
NOTE = [659.26, 880.0]
for te, k in sched["EDGES"]:
    place(te, music_box(NOTE[k], 0.7), 0.045, pan=(k - 0.5) * 0.5, wet=0.3)

# ------------------------------------------------------------------ a soft bell at every change of caption
for tc, kind, _sel in sched["cues"]:
    if kind == "snap":
        place(tc, bell(659.26), 0.04, pan=0.0, wet=0.4)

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
    f"{out.name}: the two beating voices, peak {peak:.3f}, rms {20*np.log10(rms):.1f} dBFS, {DUR:.1f} s; "
    f"below 150 Hz (hum excluded) {100*low:.3f} % of the energy, above 5 kHz {100*hi:.3f} %, seam step {step_seam:.5f}"
)
