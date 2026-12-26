#!/usr/bin/env python3
"""Strict listening-free verification of the sound of the loop.
    python3 check-audio.py assets/sfx.wav            the raw mix
    python3 check-audio.py out/<final>.mp4 --final    the mastered file (loudness, true peak, the loop seam of the mastered audio)

It measures what made an earlier sound heavy and booming: low-frequency transients (kicks, sub drops), a 50 Hz hum that sits too high in the
mix, a sudden swell or a sudden hit, hiss, and a click at the loop point. Every limit below is a hard failure.
"""
import subprocess, sys, re, tempfile, os, json
import numpy as np

path = sys.argv[1]
final = "--final" in sys.argv
SR = 48000
if path.endswith(".wav") and not final:
    import wave
    w = wave.open(path, "rb")
    assert w.getframerate() == SR and w.getnchannels() == 2 and w.getsampwidth() == 2
    raw = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").reshape(-1, 2).astype(np.float64) / 32768
else:
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-vn", "-f", "f32le", "-ac", "2", "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    raw = np.frombuffer(out, dtype="<f4").reshape(-1, 2).astype(np.float64)
x = raw.mean(axis=1)
n = len(x)
dur = n / SR
fails = []
HUM_OFF = os.path.exists(os.path.join(os.path.dirname(os.path.abspath(__file__)), "no-hum.flag"))
def must(ok, msg):
    print(("ok    " if ok else "FAIL  ") + msg)
    if not ok:
        fails.append(msg)

DUR = float(json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "assets", "sched.json")))["dur"])
must(abs(dur - DUR) < 0.06, f"duration {dur:.3f} s ({DUR} expected)")
peak = float(np.max(np.abs(raw)))
must(peak < (0.89 if final else 0.45), f"peak {peak:.3f} ({20*np.log10(peak):.1f} dBFS)")
# ---- spectrum
F = np.abs(np.fft.rfft(x * np.hanning(n))) ** 2
fr = np.fft.rfftfreq(n, 1 / SR)
tot = F[(fr > 20)].sum()
def share(lo, hi, excl=None):
    m = (fr >= lo) & (fr < hi)
    if excl:
        m &= ~((fr >= excl[0]) & (fr < excl[1]))
    return F[m].sum() / tot
sub = share(20, 100, (46, 54))
mid_low = share(100, 150)
hi = share(8000, 24000)
hum = share(46, 54)
print(f"      energy shares: 20-100 Hz without the hum {100*sub:.3f} %, 100-150 Hz {100*mid_low:.2f} %, 46-54 Hz (the hum) {100*hum:.2f} %, above 8 kHz {100*hi:.4f} %")
must(sub < 0.005, "nothing between 20 and 100 Hz except the hum (no kick, no sub drop)")
must(mid_low < 0.08, "100-150 Hz stays a minor part of the energy")
must(hum < (0.01 if HUM_OFF else 0.20), "the 50 Hz hum is not a large part of the energy")
must(hi < 0.005, "no hiss above 8 kHz")
# ---- the hum amplitude per second (house rule: unbroken, at least 0.03 in the raw mix)
w50 = 2 * np.pi * 50 / SR
amps = []
for s in range(0, n - SR + 1, SR):
    seg = x[s : s + SR]
    i = np.arange(SR)
    amps.append(2 * abs(np.sum(seg * np.exp(-1j * w50 * i))) / SR)
amps = np.array(amps)
print(f"      hum amplitude per second: min {amps.min():.3f}, max {amps.max():.3f}")
if HUM_OFF:
    must(amps.max() <= 0.006, "the 50 Hz hum is switched off (nothing above 0.006 at 50 Hz)")
else:
    must(amps.min() >= (0.0 if final else 0.03), "the hum is unbroken at the house minimum")
if not HUM_OFF:
    must(amps.max() <= (0.11 if final else 0.06), "the hum is not loud after mastering" if final else "the raw hum is at the minimum")
# ---- transients: a short-term level may not jump above the typical level
win = int(SR * 0.050)
hop = int(SR * 0.010)
env = np.array([np.sqrt(np.mean(x[i : i + win] ** 2)) + 1e-12 for i in range(0, n - win, hop)])
envdb = 20 * np.log10(env)
rise = float(np.max(envdb) - np.median(envdb))
print(f"      short-term level: median {np.median(envdb):.1f} dBFS, max {np.max(envdb):.1f} dBFS (a rise of {rise:.1f} dB)")
must(rise < 11.0, "no sudden hit: the loudest 50 ms is less than 11 dB above the median")
# low band envelope: 60-200 Hz band-passed (FFT)
def band(sig, lo, hi_):
    X = np.fft.rfft(sig)
    f = np.fft.rfftfreq(len(sig), 1 / SR)
    X[(f < lo) | (f > hi_)] = 0
    return np.fft.irfft(X, len(sig))
lowband = band(x, 60, 200)
lenv = np.array([np.sqrt(np.mean(lowband[i : i + win] ** 2)) + 1e-12 for i in range(0, n - win, hop)])
lrise = 20 * np.log10(np.max(lenv) / np.median(lenv))
print(f"      60-200 Hz band: peak {lrise:.1f} dB above its median")
must(lrise < 9.0, "no low-frequency thump (the 60-200 Hz band never jumps more than 9 dB)")
# one second at a time: a steady level (the mastered loop should not swell and fade)
sec = np.array([20 * np.log10(np.sqrt(np.mean(x[s : s + SR] ** 2)) + 1e-12) for s in range(0, n - SR + 1, SR)])
print(f"      level per second: {sec.min():.1f} .. {sec.max():.1f} dBFS (spread {sec.max()-sec.min():.1f} dB)")
must(sec.max() - sec.min() < 5.0, "the level is steady from second to second")
# ---- the loop seam
step = float(np.max(np.abs(raw[0] - raw[-1])))
typ = float(np.median(np.abs(np.diff(raw[:, 0]))))
first = float(np.max(np.abs(raw[: int(SR * 0.02)])))
print(f"      seam: last-to-first step {step:.5f} (typical sample step {typ:.5f}); the first 20 ms peak at {first:.4f}")
must(step < 8 * max(typ, 2e-4) + 0.02 * peak, "no click at the loop point")
must(first < 1.5 * float(np.percentile(np.abs(raw), 99.5)) + 1e-3, "no start-up burst in the first 20 ms")
if final:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    I = float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", r)[-1])
    LRA = float(re.findall(r"LRA:\s+(-?\d+\.\d+) LU", r)[-1])
    TP = float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", r)[-1])
    print(f"      loudness: {I:.1f} LUFS, range {LRA:.1f} LU, true peak {TP:.1f} dBFS")
    must(abs(I + 14.0) < 0.8, "integrated loudness -14 LUFS")
    must(TP <= -1.0, "true peak at or below -1 dBFS")
    must(LRA < 7.0, "loudness range under 7 LU (no big swells)")
print("AUDIO CHECK " + ("FAILED: " + "; ".join(fails) if fails else "PASSED"))
sys.exit(1 if fails else 0)
