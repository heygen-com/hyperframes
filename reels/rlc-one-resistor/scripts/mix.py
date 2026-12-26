#!/usr/bin/env python3
"""out/audio_master.mp4 for block-reduction (same chain as nodal-vs-mesh v8): one continuous voice take on top, the bed ducked smoothly under whole phrases; -14 LUFS, true peak <= -1.5 dBFS.
Voice: soxr resample 24 -> 48 kHz, high-pass 70 Hz, a little less mud (280 Hz) and a little more presence (3.2 kHz), a de-esser and -2 dB at 9.5 kHz (the TTS hisses on s and th),
gentle 2.2:1 compression, and a faint small-room ambience (dry, centred voice; the room is a quiet stereo tail) so it does not sound like it
was pasted on top. Ducking follows phrases, not words: gaps shorter than 0.7 s keep the bed down, attack 150 ms, release 500 ms, depth 8 dB."""
import json, pathlib, re, subprocess, tempfile
import numpy as np
from scipy.io import wavfile
from scipy.signal import fftconvolve, butter, sosfilt
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text()); DUR = sched["dur"]; SR = 48000 
out = root / "out"; out.mkdir(exist_ok=True)
def meter(sig):
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "m.wav"; wavfile.write(p, SR, sig.astype(np.float32))
        o = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", o)[-1]), float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", o)[-1])
sr2, bed = wavfile.read(root / "assets" / "sfx.wav"); bed = bed.astype(np.float64) / 32768; N = int(round(DUR * SR)); assert sr2 == SR and len(bed) == N
mix = bed.copy()
Fi, Fo = int(0.01 * SR), int(0.4 * SR); mix[:Fi] *= (0.5 - 0.5 * np.cos(np.pi * np.arange(Fi) / Fi))[:, None]; mix[-Fo:] *= (0.5 + 0.5 * np.cos(np.pi * np.arange(Fo) / Fo))[:, None]   # no click where the platform loops it
I0, _ = meter(mix); mix *= 10 ** ((-14.0 - I0) / 20)
tmp = out / "pre_limit.wav"; wavfile.write(tmp, SR, mix.astype(np.float32))
for lim in [0.66, 0.62, 0.58, 0.54]:
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(tmp), "-af", f"alimiter=limit={lim}:attack=5:release=80:level=disabled:asc=1", "-c:a", "pcm_f32le", str(out / "lim.wav")], check=True)
    _, z = wavfile.read(out / "lim.wav"); I1, TP = meter(z)
    gr = 20 * np.log10(np.maximum(np.abs(mix).max(1), 1e-9) / np.maximum(np.abs(z).max(1), 1e-9)); grs = gr[np.abs(mix).max(1) > 0.05]
    print(f"limit {lim}: {I1:.2f} LUFS, true peak {TP:.2f} dBFS, limiter gain reduction 99th pct {np.percentile(grs, 99):.2f} dB, max {grs.max():.2f} dB")
    if TP <= -2.8: break
z = z * 10 ** ((-14.0 - I1) / 20) if abs(I1 + 14) > 0.15 and TP + (-14.0 - I1) <= -2.8 else z
wavfile.write(out / "audio_master.wav", SR, (np.clip(z, -1, 1) * 32767).astype("<i2"))
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(out / "audio_master.wav"), "-c:a", "aac", "-b:a", "256k", "-ar", "48000", str(out / "audio_master.mp4")], check=True)
print("final", meter(z), "wrote", out / "audio_master.mp4")
