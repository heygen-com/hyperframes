#!/usr/bin/env python3
"""Generate assets/sfx.wav (48 kHz stereo, 16-bit) for the windup-pi loop from assets/sched.json.

A quiet, warm, loopable sound: nothing below 100 Hz, hum off (no-hum.flag), no note on the loop point.
  note   a soft music-box note tied to something visible (the line moving, each end of the window, the taper)
  bell   a soft bell at every change of caption (the cues)
  pad    an open fifth (165 and 247.5 Hz, whole cycles in the loop) with a slow tremolo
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
    i = int(round(t0 * SR)) % n
    idx = (np.arange(len(sig)) + i) % n
    s = sig * gain
    l = np.cos((pan + 1) * np.pi / 4)
    r = np.sin((pan + 1) * np.pi / 4)
    np.add.at(dry[0], idx, s * l * 1.414)
    np.add.at(dry[1], idx, s * r * 1.414)
    np.add.at(send, idx, s * wet)

def music_box(f0, length=0.9):
    k = int(SR * length)
    tt = np.arange(k) / SR
    ph = rng.uniform(0, 2 * np.pi, 3)
    s = np.sin(2 * np.pi * f0 * tt + ph[0]) + 0.22 * np.sin(2 * np.pi * 2 * f0 * tt + ph[1]) * np.exp(-tt / 0.08) + 0.08 * np.sin(2 * np.pi * 3 * f0 * tt + ph[2]) * np.exp(-tt / 0.05)
    s *= np.exp(-tt / 0.22) * np.minimum(1, tt / 0.004)
    return s

def bell(f0, length=1.4):
    k = int(SR * length)
    tt = np.arange(k) / SR
    s = np.zeros(k)
    for ratio_, a, tau in [(1.0, 1.0, 0.55), (2.76, 0.30, 0.25), (5.4, 0.10, 0.12)]:
        s += a * np.sin(2 * np.pi * f0 * ratio_ * tt) * np.exp(-tt / tau)
    return s * np.minimum(1, tt / 0.003)

# notes: the setpoint rising / falling, the plain output leaving saturation, the plain output back
PITCH = [523.25, 329.63, 392.0, 587.33]
PAN = [0.0, 0.0, -0.3, 0.3]
for (te, i) in sched["NOTES"]:
    place(te, music_box(PITCH[i], 0.9), 0.05, pan=PAN[i], wet=0.3)
for tc, kind, _sel in sched["cues"]:
    if kind == "snap":
        place(tc, bell(659.26), 0.04, pan=0.0, wet=0.4)

# the voice of the integral: a soft tone whose pitch follows the stored I (rising as the tank fills, falling as it empties).
# The pitch is a table function of the loop time, and the phase is closed by a tiny linear pitch correction: gapless across the seam.
Itab = np.array(sched["I"])
FSI = float(sched["FS"])
Ix = np.interp(t * FSI, np.arange(len(Itab)), Itab)
fv = 280.0 + 16.0 * Ix                      # 286 .. 500 Hz: always above 150 Hz
cyc = np.cumsum(fv) / SR
corr = (round(cyc[-1]) - cyc[-1]) / n       # cycles to add per sample so that the total is a whole number
cyc = cyc + corr * np.arange(1, n + 1)
voice = 0.030 * (np.sin(2 * np.pi * cyc) + 0.25 * np.sin(4 * np.pi * cyc + 0.6))
dry[0] += voice * 0.9
dry[1] += voice * 1.1
send += voice * 0.3

pad = np.zeros(n)
for f0, amp in [(165.0, 0.05), (247.5, 0.045)]:
    assert abs(f0 * DUR - round(f0 * DUR)) < 1e-9
    pad += amp * np.sin(2 * np.pi * f0 * t)
pad *= 1 + 0.18 * np.sin(2 * np.pi * (3 / DUR) * t)
dry[0] += pad * 0.95
dry[1] += pad * 1.05
send += pad * 0.25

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

L = dry[0] + 0.5 * circ_conv(send, make_ir(1))
R = dry[1] + 0.5 * circ_conv(send, make_ir(2))
hum = 0.0 * np.sin(2 * np.pi * 50.0 * t)   # off on purpose (no-hum.flag)
mix = np.stack([L + hum, R + hum])
peak = float(np.max(np.abs(mix)))
assert peak < 0.45, f"the loop must stay quiet: peak {peak:.3f}"
step_seam = float(np.max(np.abs(mix[:, 0] - mix[:, -1])))
step_typ = float(np.median(np.abs(np.diff(mix[0]))))
assert step_seam < 6 * max(step_typ, 1e-4) + 0.01, f"seam step {step_seam} against typical {step_typ}"
pcm = (np.clip(mix.T, -1, 1) * 32767).astype("<i2")
out = root / "assets" / "sfx.wav"
with wave.open(str(out), "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes(pcm.tobytes())
mono = mix.mean(axis=0)
rms = float(np.sqrt(np.mean(mono ** 2)))
print(f"{out.name}: {len(sched['NOTES'])} notes + bells, peak {peak:.3f}, rms {20*np.log10(rms):.1f} dBFS, {DUR:.1f} s, seam step {step_seam:.5f}")
