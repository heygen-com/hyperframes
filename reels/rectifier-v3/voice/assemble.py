#!/usr/bin/env python3
"""Join the energetic hook take and the calm body take into take.wav (24 kHz): hook speech, a 0.40 s breath gap, body speech.
Only silence is cut (one long sentence pause 0.66 s -> 0.45 s); the hook is level-matched to the body (speech RMS). Writes phrases.json:
start / end of every spoken phrase in take.wav (from silencedetect on the source takes, mapped through the cuts)."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hook.wav"); b, _ = rd("body.wav")
HOOK = (0.22, 3.97)                 # hook speech: 0.28 .. 3.91 (a little air kept on each side)
HP = [("Same rectifier.", 0.28, 1.40), ("Two loads. Completely different output.", 1.68, 3.91)]
BP = [("Six thyristors fire in turn,", 0.30, 2.70), ("one every sixty degrees,", 2.85, 4.65), ("and the output rides the highest line voltage.", 4.83, 7.26),
      ("With an inductor in the load,", 7.72, 9.18), ("the current stays smooth,", 9.36, 10.88), ("and the average voltage falls with cos α.", 11.02, 13.80),
      ("Past sixty degrees, the voltage even dips below zero,", 14.22, 18.10), ("yet the current keeps flowing.", 18.29, 19.60),
      ("Swap the inductor for a capacitor:", 20.26, 22.34), ("now the voltage stays flat,", 22.52, 24.16), ("close to the peak,", 24.37, 25.35),
      ("and the current arrives in sharp spikes.", 25.56, 27.66), ("The inductor smooths the current.", 28.13, 29.66), ("The capacitor smooths the voltage.", 30.03, 31.76)]
CUT = (19.73, 19.94)                # inside the 19.60 .. 20.26 pause: 0.66 s -> 0.45 s
def rms(x, spans): return np.sqrt(np.mean(np.concatenate([x[int(a * sr):int(c * sr)] for _, a, c in spans]) ** 2))
g = rms(b, BP) / rms(h, HP); h = h * g; print("hook gain", round(20 * np.log10(g), 2), "dB")
fade = lambda x, n: (x[:n].__imul__(np.sin(np.linspace(0, np.pi / 2, n))), x[-n:].__imul__(np.cos(np.linspace(0, np.pi / 2, n))), x)[2]
H = fade(h[int(HOOK[0] * sr):int(HOOK[1] * sr)].copy(), int(0.02 * sr))
GAP = np.zeros(int(0.40 * sr))
B0 = 0.24; B1 = 31.86
p1 = b[int(B0 * sr):int(CUT[0] * sr)].copy(); p2 = b[int(CUT[1] * sr):int(B1 * sr)].copy()
n = int(0.03 * sr); xf = p1[-n:] * np.cos(np.linspace(0, np.pi / 2, n)) + p2[:n] * np.sin(np.linspace(0, np.pi / 2, n))
body = fade(np.concatenate([p1[:-n], xf, p2[n:]]), int(0.02 * sr))
out = np.concatenate([H, GAP, body])
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
off_b = len(H) / sr + 0.40
def mb(t): return off_b + (t - B0) - (CUT[1] - CUT[0] if t >= CUT[1] else 0) - (n / sr if t >= CUT[1] else 0)
ph = [(s, round(a - HOOK[0], 3), round(c - HOOK[0], 3)) for s, a, c in HP] + [(s, round(mb(a), 3), round(mb(c), 3)) for s, a, c in BP]
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "phrases": ph}, open("phrases.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(p) for p in ph]
