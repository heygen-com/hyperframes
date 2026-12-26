#!/usr/bin/env python3
"""out/audio_master.mp4 for rectifier v3 (from nodal-vs-mesh v6 mix): one voice track (hook take + body take) on top, the bed ducked under whole phrases; fade in 0.15 s / out 0.4 s; -14 LUFS, true peak <= -1.5 dBFS.
Voice: soxr resample 24 -> 48 kHz, high-pass 70 Hz, a little less mud (280 Hz) and a little more presence (3.2 kHz), a de-esser and -2 dB at 9.5 kHz (the TTS hisses on s and th),
gentle 2.2:1 compression, and a faint small-room ambience (dry, centred voice; the room is a quiet stereo tail) so it does not sound like it
was pasted on top. Ducking follows phrases, not words: gaps shorter than 0.7 s keep the bed down, attack 150 ms, release 500 ms, depth 8 dB."""
import json, pathlib, re, subprocess, tempfile
import numpy as np
from scipy.io import wavfile
from scipy.signal import fftconvolve, butter, sosfilt
root = pathlib.Path(__file__).resolve().parent.parent
sched = json.loads((root / "assets" / "sched.json").read_text()); DUR = sched["dur"]; SR = 48000; LEAD = sched["LEAD"]
out = root / "out"; out.mkdir(exist_ok=True)
vp = out / "voice_proc.wav"
chain = ("aresample=48000:resampler=soxr:precision=28,highpass=f=70:poles=2,equalizer=f=280:t=q:w=1.0:g=-1.5,"
         "equalizer=f=3200:t=q:w=1.2:g=1.0,deesser=i=0.6:m=0.6:f=0.45:s=o,equalizer=f=9500:t=q:w=1.0:g=-2,acompressor=threshold=-24dB:ratio=2.2:attack=12:release=160:knee=6:makeup=2")
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(root / "voice" / "take.wav"), "-af", chain, "-c:a", "pcm_f32le", str(vp)], check=True)
sr, v = wavfile.read(vp); v = v.astype(np.float64); assert sr == SR and v.ndim == 1
# faint small room: two decorrelated exponentially decaying noise tails (RT60 ~0.32 s), low-passed, 12 ms pre-delay, -21 dB
rng = np.random.default_rng(7); n = int(0.5 * SR); tt = np.arange(n) / SR; env = np.exp(-6.9 * tt / 0.32); lp = butter(2, 5000, "lp", fs=SR, output="sos")
irs = [sosfilt(lp, rng.standard_normal(n) * env) for _ in range(2)]; irs = [np.concatenate([np.zeros(int(0.012 * SR)), h / np.sqrt(np.sum(h ** 2))]) for h in irs]
wet = [fftconvolve(v, h)[:len(v)] for h in irs]; g_wet = 10 ** (-21 / 20)
N = int(round(DUR * SR)); a = int(round(LEAD * SR)); assert a + len(v) <= N, "voice longer than the reel"
voice = np.zeros((N, 2)); voice[a:a + len(v), 0] = v + g_wet * wet[0]; voice[a:a + len(v), 1] = v + g_wet * wet[1]
# phrase-level voice activity: 20 ms RMS above -42 dBFS, short gaps (< 0.7 s) filled, then smooth attack / release
hop = int(0.02 * SR); fr = np.sqrt(np.array([np.mean(voice[i:i + hop, 0] ** 2) for i in range(0, N, hop)]) + 1e-12); act = (20 * np.log10(fr) > -42).astype(float)
idx = np.where(act > 0)[0]
for i, j in zip(idx[:-1], idx[1:]):
    if 1 < j - i <= int(0.7 / 0.02): act[i:j] = 1
g = np.zeros_like(act); y = 0.0
for i, x in enumerate(act):
    c = 0.02 / (0.15 if x > y else 0.5); y += (x - y) * min(1, c); g[i] = y
duck = 1 - (1 - 10 ** (-8 / 20)) * np.repeat(g, hop)[:N]
sr2, bed = wavfile.read(root / "assets" / "sfx.wav"); bed = bed.astype(np.float64) / 32768; assert sr2 == SR and len(bed) == N
mix = voice + bed * duck[:, None] * 0.9
def meter(sig):
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "m.wav"; wavfile.write(p, SR, sig.astype(np.float32))
        o = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    return float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", o)[-1]), float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", o)[-1])
Fi, Fo = int(0.15 * SR), int(0.4 * SR); mix[:Fi] *= (0.5 - 0.5 * np.cos(np.pi * np.arange(Fi) / Fi))[:, None]; mix[-Fo:] *= (0.5 + 0.5 * np.cos(np.pi * np.arange(Fo) / Fo))[:, None]   # no click where the platform loops it
I0, _ = meter(mix); mix *= 10 ** ((-14.0 - I0) / 20)
tmp = out / "pre_limit.wav"; wavfile.write(tmp, SR, mix.astype(np.float32))
for lim in [0.80, 0.76, 0.72, 0.68]:
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(tmp), "-af", f"alimiter=limit={lim}:attack=5:release=80:level=disabled:asc=1", "-c:a", "pcm_f32le", str(out / "lim.wav")], check=True)
    _, z = wavfile.read(out / "lim.wav"); I1, TP = meter(z)
    gr = 20 * np.log10(np.maximum(np.abs(mix).max(1), 1e-9) / np.maximum(np.abs(z).max(1), 1e-9)); grs = gr[np.abs(mix).max(1) > 0.05]
    print(f"limit {lim}: {I1:.2f} LUFS, true peak {TP:.2f} dBFS, limiter gain reduction 99th pct {np.percentile(grs, 99):.2f} dB, max {grs.max():.2f} dB")
    if TP <= -1.6: break
z = z * 10 ** ((-14.0 - I1) / 20) if abs(I1 + 14) > 0.15 and TP + (-14.0 - I1) <= -1.6 else z
wavfile.write(out / "audio_master.wav", SR, (np.clip(z, -1, 1) * 32767).astype("<i2"))
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(out / "audio_master.wav"), "-c:a", "aac", "-b:a", "256k", "-ar", "48000", str(out / "audio_master.mp4")], check=True)
print("final", meter(z), "wrote", out / "audio_master.mp4")
