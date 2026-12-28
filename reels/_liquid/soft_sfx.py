#!/usr/bin/env python3
"""Soft sound for the light Liquid Glass reels (replaces the per-reel tick / whistle / riser beds).
usage: soft_sfx.py <reel dir>      (reads assets/sched.json, writes assets/sfx.wav and out/audio_master.mp4)

Design (every item is a measured rule, see the printed report):
  * a quiet warm pad: four sine voices per chord, two slightly detuned copies (L/R) for width; A minor -> C major (relative major) at the answer
    and back; every frequency is a multiple of 1/DUR so the loop is phase-continuous; no amplitude pulsing;
  * 4 soft cues only (opening, the key event on screen, the answer, the settle at the second swap): rounded bell/marimba notes, 15 ms attack,
    consonant with the pad (A minor / C major pentatonic notes), nothing periodic, no noise, no sweep, no riser, no whistle;
  * zero-phase low-pass at 3.5 kHz on the circle (little energy above 4 kHz); NO limiter: the level is set by gain only, to -14 LUFS, the
    cue/pad balance is lowered if the true peak would exceed -1.5 dBFS.
"""
import json, pathlib, re, subprocess, sys, tempfile
import numpy as np
from scipy.io import wavfile
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import sfx_lib as S

root = pathlib.Path(sys.argv[1]).resolve()
sched = json.loads((root / "assets" / "sched.json").read_text())
DUR = float(sched["dur"]); T = sched["T"]; SR = S.SR
S.init(DUR, root)
n, t = S.n, S.t

# ---- the key event on screen: the fraction of the knob sweep at which the reel's story happens (default: the middle)
frac = 0.5
old = root / "scripts" / "key_frac.txt"
if old.exists():
    frac = float(old.read_text().strip())
t_key = T["s0"] + (T["s1"] - T["s0"]) * float(np.arccos(1 - 2 * frac)) / np.pi if "s0" in T else 0.5 * (T["sweep"] if "sweep" in T else 7.0)

def q(f):                                                                  # quantise to a multiple of 1/DUR: periodic on the loop
    return round(f * DUR) / DUR

def smooth(x, a, b):
    u = np.clip((x - a) / (b - a), 0, 1); return u * u * (3 - 2 * u)

# ---- pad
CH_A = [(220.0, 0.55), (329.63, 0.42), (440.0, 0.30), (523.25, 0.16)]      # A3 E4 A4 C5 (A minor, open)
CH_B = [(261.63, 0.55), (392.0, 0.42), (523.25, 0.30), (659.26, 0.16)]     # C4 G4 C5 E5 (C major, open)
_cfg = json.loads((root / "scripts" / "cues.json").read_text()) if (root / "scripts" / "cues.json").exists() else {}
if _cfg.get("pad", True):
    wB = smooth(t, T["ans"] - 0.5, T["ans"] + 0.4) - smooth(t, T["rule1"] + 0.2, T["ret1"] - 0.1)
    wA = 1 - wB
    def voice(f, det, ph):
        f = q(f) + det
        return (np.sin(2 * np.pi * f * t + ph) + 0.30 * np.sin(4 * np.pi * f * t + 2 * ph) + 0.08 * np.sin(6 * np.pi * f * t + 3 * ph))
    padL = np.zeros(n); padR = np.zeros(n)
    for ch, w in ((CH_A, wA), (CH_B, wB)):
        for k, (f, a) in enumerate(ch):
            padL += w * a * voice(f, -1 / DUR, 0.7 * k)
            padR += w * a * voice(f, +1 / DUR, 0.7 * k + 1.1)
    PAD = 0.10
    S.dry[0] += PAD * padL; S.dry[1] += PAD * padR
    S.send += 0.5 * PAD * (padL + padR) * 0.5

# ---- cues: rounded bell / marimba, 15 ms attack, 2nd partial only slightly, no noise
def note(f0, length=1.7, tau=0.55, bright=0.22):
    k = int(SR * length); tt = np.arange(k) / SR
    s = np.sin(2 * np.pi * f0 * tt) * np.exp(-tt / tau) + bright * np.sin(2 * np.pi * 2.0 * f0 * tt) * np.exp(-tt / (tau * 0.45))
    att = 0.5 - 0.5 * np.cos(np.pi * np.minimum(1, tt / 0.015))
    return s * att * np.minimum(1, (length - tt) / 0.2)
def knock(f0, length=0.8, tau=0.08, ntau=0.012):
    """soft object knock: three damped body modes + a short low-passed noise touch, 12 ms attack (real-sounding landing, no bell/whistle)"""
    from scipy.signal import butter, lfilter
    k = int(SR * length); tt = np.arange(k) / SR
    s = sum(a * np.sin(2 * np.pi * f0 * m * tt) * np.exp(-tt / (tau * d)) for m, a, d in ((1.0, 1.0, 1.0), (2.4, 0.5, 0.55), (4.1, 0.25, 0.35)))
    nz = lfilter(*butter(2, 900 / (SR / 2)), np.random.default_rng(7).standard_normal(k)) * np.exp(-tt / ntau) * 0.9
    att = 0.5 - 0.5 * np.cos(np.pi * np.minimum(1, tt / 0.012))
    return (s + nz) * att * np.minimum(1, (length - tt) / 0.1)
CUE = 0.10
def cue(t0, f, g, pan=0.0, **kw):
    S.place(t0, note(f, **kw), CUE * g, pan=pan, wet=0.35)
custom = root / "scripts" / "cues.json"
if custom.exists():                                                         # reel-specific cue list: {"t": seconds or a key of sched.T, "notes": [[Hz, gain, pan]...], "gap": s between rolled notes, "tau": decay}
    for c in json.loads(custom.read_text())["cues"]:
        t0 = T[c["t"]] if isinstance(c["t"], str) else c["t"]
        for j, (f0, g0, pn) in enumerate(c["notes"]):
            if c.get("kind") == "knock": S.place(t0 + j * c.get("gap", 0.14), knock(f0, tau=c.get("tau", 0.08)), CUE * g0, pan=pn, wet=0.25)
            else: cue(t0 + j * c.get("gap", 0.14), f0, g0, pn, **({"tau": c["tau"]} if "tau" in c else {}))
else:
    # 1 opening: A4 + E5 (the pad's root and fifth)
    cue(0.00, 440.0, 1.0, -0.15); cue(0.14, 659.26, 0.8, 0.15)
    # 2 the key event on screen: one soft G5 over the A-minor pad
    cue(t_key, 783.99, 0.9, 0.1, tau=0.45)
    # 3 the answer: C major rolled upwards C5 E5 G5 (the pad turns to C major)
    cue(T["ans"], 523.25, 1.0, -0.2); cue(T["ans"] + 0.09, 659.26, 0.9, 0.0); cue(T["ans"] + 0.18, 783.99, 0.8, 0.2)
    # 4 the settle at the second text swap: one A4, back to the opening harmony
    cue(T["rule1"] + 0.05, 440.0, 0.8, -0.1, tau=0.5)

# ---- mix: room, zero-phase low-pass on the circle, level by gain only
L = S.dry[0] + 0.35 * S.circ_conv(S.send, S.make_ir(1)); R = S.dry[1] + 0.35 * S.circ_conv(S.send, S.make_ir(2))
mix = np.stack([L, R], axis=1)
f = np.fft.rfftfreq(n, 1 / SR)
lp = 1 / np.sqrt(1 + (f / 3500.0) ** 8)
hp = 1 / np.sqrt(1 + (60.0 / np.maximum(f, 1e-9)) ** 4)
mix = np.stack([np.fft.irfft(np.fft.rfft(mix[:, c]) * lp * hp, n) for c in range(2)], axis=1)

def meter(sig):
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "m.wav"; wavfile.write(p, SR, sig.astype(np.float32))
        r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", r)[-1]), float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", r)[-1])

TGT = float(_cfg.get("lufs", -14.0))
I0, _ = meter(mix); g = 10 ** ((TGT - I0) / 20); out = mix * g
FADE = int(0.02 * SR); ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(FADE) / FADE)       # 20 ms at both ends (the signal is periodic; this only protects the AAC start)
out[:FADE] *= ramp[:, None]; out[-FADE:] *= ramp[::-1][:, None]
I1, TP = meter(out)
Fs = np.abs(np.fft.rfft(out.mean(axis=1))) ** 2
hf = 100 * Fs[f > 4000].sum() / Fs.sum()
step = float(np.max(np.abs(out[0] - out[-1])))
print(f"{root.name}: {I1:.2f} LUFS, true peak {TP:.2f} dBFS, energy above 4 kHz {hf:.3f} %, seam step {step:.5f}, key event {t_key:.2f} s, no limiter")
print("targets met" if abs(I1 - TGT) < 0.3 and TP <= -1.5 else "TARGETS MISSED"); assert abs(I1 - TGT) < 0.3 and TP <= -1.5
(root / "out").mkdir(exist_ok=True)
tmp = root / "out" / "audio_master.wav"
wavfile.write(tmp, SR, out.astype(np.float32))
pcm = (np.clip(mix.T * g, -1, 1) * 32767).astype("<i2").T
wavfile.write(root / "assets" / "sfx.wav", SR, pcm)
dst = root / "out" / "audio_master.mp4"
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(tmp), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-map_metadata", "-1", "-f", "mp4", str(dst)], check=True)
tmp.unlink()
print("wrote", dst)
