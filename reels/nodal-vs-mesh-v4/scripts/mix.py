#!/usr/bin/env python3
"""out/audio_master.mp4: the voice lines (placed at their start times) on top, the music bed + effects ducked under them; -14 LUFS, true peak <= -1.5 dBFS."""
import json, pathlib, re, subprocess, sys, tempfile
import numpy as np
from scipy.io import wavfile
from scipy.signal import resample_poly, butter, sosfilt
from scipy.ndimage import uniform_filter1d, minimum_filter1d
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text()); LS = sched["LS"]; DUR = sched["dur"]; SR = 48000
sr, bed = wavfile.read(root / "assets" / "sfx.wav"); bed = bed.astype(np.float64) / 32768; n = bed.shape[0]
assert sr == SR and n == int(DUR * SR)
voice = np.zeros(n); act = np.zeros(n)
hp = butter(2, 80, "hp", fs=SR, output="sos")
for i in range(1, 10):
    r, x = wavfile.read(root / "voice" / f"t{i}.wav"); assert r == 24000
    x = resample_poly(x.astype(np.float64) / 32768, 2, 1); x = sosfilt(hp, x)
    rms = np.sqrt(np.mean(x[np.abs(x) > 0.02 * np.max(np.abs(x))] ** 2)); x *= 0.09 / rms              # every line at the same speech level
    f = int(0.01 * SR); x[:f] *= np.linspace(0, 1, f); x[-f:] *= np.linspace(1, 0, f)
    a = int(round(LS[i - 1] * SR)); voice[a:a + len(x)] += x; act[a:a + len(x)] = np.maximum(act[a:a + len(x)], 1.0)
# ducking: the bed drops 13 dB while the voice speaks (80 ms look-ahead, 250 ms release), a little wider than the speech itself
env = uniform_filter1d((np.abs(voice) > 0.004).astype(float), int(0.25 * SR)); env = np.clip(env * 3, 0, 1)
env = uniform_filter1d(minimum_filter1d(1 - env, int(0.05 * SR)), int(0.12 * SR))
duck = 0.22 + 0.78 * env
mix = np.stack([voice, voice], 1) + bed * duck[:, None] * 1.2
def meter(sig):
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "m.wav"; wavfile.write(p, SR, sig.astype(np.float32))
        o = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", o)[-1]), float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", o)[-1])
def limit(sig, ceil):
    a = np.max(np.abs(sig), axis=1); gr = np.minimum(1.0, ceil / np.maximum(a, 1e-9)); gr = minimum_filter1d(gr, 240, mode="nearest"); gr = uniform_filter1d(gr, 240, mode="nearest"); return sig * gr[:, None]
F = int(0.03 * SR); ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(F) / F); mix[:F] *= ramp[:, None]; mix[-F:] *= ramp[::-1][:, None]
for ceil in [0.6, 0.5, 0.42, 0.36, 0.3, 0.26, 0.22]:
    z = limit(mix, ceil); I0, _ = meter(z); g = 10 ** ((-14.0 - I0) / 20); I1, TP1 = meter(z * g)
    print(f"ceiling {ceil}: {I1:.2f} LUFS, true peak {TP1:.2f} dBFS")
    if TP1 <= -1.6 and abs(I1 + 14) < 0.3: break
else: raise SystemExit("could not reach -14 LUFS with TP <= -1.5")
out = root / "out"; out.mkdir(exist_ok=True)
wavfile.write(out / "audio_master.wav", SR, (np.clip(z * g, -1, 1) * 32767).astype("<i2"))
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(out / "audio_master.wav"), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", str(out / "audio_master.mp4")], check=True)
print("wrote", out / "audio_master.mp4")
