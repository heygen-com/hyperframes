#!/usr/bin/env python3
"""Master the looped sound so that it stays seamless: out/audio_master.mp4 (an audio-only mp4, AAC 48 kHz, -14 LUFS).

The standard export masters the sound with a high-pass filter that starts from silence. For a loop that is a problem: the filtered 50 Hz
hum has a different phase at the end of the file than the filter's start-up state at the beginning, and the step across the loop point
becomes an audible tick every 24 s. Here the same band limits (high-pass 40 Hz, low-pass 19 kHz, second order magnitudes) are applied
on the circle in the frequency domain (zero phase), so the mastered signal is exactly as periodic as the raw one; the gain that sets
-14 LUFS (true peak at most -1.5 dBFS) is found with ffmpeg's EBU R128 meter. The result is passed to export-4k.sh as the approved audio.
"""
import pathlib, re, subprocess, sys, tempfile
import numpy as np
from scipy.io import wavfile

root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
sr, pcm = wavfile.read(root / "assets" / "sfx.wav")
assert sr == 48000 and pcm.ndim == 2 and pcm.shape[1] == 2
x = pcm.astype(np.float64) / 32768
n = x.shape[0]
f = np.fft.rfftfreq(n, 1 / sr)
hp = 1 / np.sqrt(1 + (40.0 / np.maximum(f, 1e-9)) ** 4)
lp = 1 / np.sqrt(1 + (f / 19000.0) ** 4)
H = hp * lp
y = np.stack([np.fft.irfft(np.fft.rfft(x[:, c]) * H, n) for c in range(2)], axis=1)

def meter(sig):
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "m.wav"
        wavfile.write(p, sr, sig.astype(np.float32))
        r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", str(p), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    I = float(re.findall(r"I:\s+(-?\d+\.\d+) LUFS", r)[-1])
    TP = float(re.findall(r"Peak:\s+(-?\d+\.\d+) dBFS", r)[-1])
    return I, TP

# 4 ms raised-cosine fades at both ends: an AAC stream starts from silence, so an abrupt start (a signal that is not zero in the first sample)
# is coded with a burst of pre-echo, and the loop point would tick; with the fades both ends meet at zero, a dip of a few milliseconds
FADE = int(0.030 * sr)
ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(FADE) / FADE)
y[:FADE] *= ramp[:, None]
y[-FADE:] *= ramp[::-1][:, None]

# a transparent look-ahead limiter (5 ms, circular, so the loop point stays continuous): the music-box notes are short and peaky, and
# without it the true-peak ceiling would hold the loudness below the -14 LUFS target
from scipy.ndimage import minimum_filter1d, uniform_filter1d
def limit(sig, ceil):
    a = np.max(np.abs(sig), axis=1)
    gr = np.minimum(1.0, ceil / np.maximum(a, 1e-9))
    gr = minimum_filter1d(gr, 240, mode="wrap")
    gr = uniform_filter1d(gr, 240, mode="wrap")
    return sig * gr[:, None]
best = None
for ceil in [0.5, 0.4, 0.34, 0.30, 0.27, 0.24, 0.21, 0.19, 0.17, 0.15, 0.13]:
    z = limit(y, ceil)
    z[:FADE] *= 1.0
    I0, TP0 = meter(z)
    gain_db = -14.0 - I0
    I1, TP1 = meter(z * 10 ** (gain_db / 20))
    print(f"ceiling {ceil}: raw {I0:.2f} LUFS, gain {gain_db:+.2f} dB -> {I1:.2f} LUFS, true peak {TP1:.2f} dBFS")
    if TP1 <= -2.7:
        best = z
        break
assert best is not None, "no limiter ceiling reaches the target"
y = best
out = root / "out"
out.mkdir(exist_ok=True)
tmp = out / "audio_master.wav"
wavfile.write(tmp, sr, (y * 10 ** (gain_db / 20)).astype(np.float32))
dst = out / "audio_master.mp4"
subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(tmp), "-c:a", "aac", "-b:a", "190k", "-ar", "48000", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact", "-f", "mp4", str(dst)], check=True)
tmp.unlink()
print("wrote", dst)
