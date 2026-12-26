#!/usr/bin/env python3
"""v2 voice: energetic hook take (atempo 1.08) + calm body take, cut into units and re-placed with explicit gaps (no cutting inside a unit).
Hook speech starts at take time 0.08 (video 0.18 s, LEAD 0.1 s); 'Watch.' starts at 2.90 (video 3.0 s). Writes take.wav and segs.json."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("bodyf.wav"); K = 1.08
# units: (a, b, [(text, a, b)...], gap after)
HU = [(0.27, 2.30, [("All of this...", 0.27, 0.93), ("is just", 1.09, 1.55), ("ONE block.", 1.72, 2.30)])]
BU = [(0.25, 0.62, [("Watch.", 0.25, 0.62)], 0.30),
      (1.25, 2.68, [("Parallel paths add.", 1.25, 2.68)], 0.30),
      (3.28, 8.82, [("Slide the takeoff point past that block,", 3.28, 5.77), ("and H1 gets divided by G3 plus G4.", 6.03, 8.82)], 0.30),
      (9.47, 12.40, [("The inner loop closes around G2 and that block.", 9.47, 12.40)], 0.30),
      (12.95, 13.98, [("Series with G1.", 12.95, 13.98)], 0.30),
      (14.62, 18.09, [("The outer loop closes with H1 over G3 plus G4.", 14.62, 18.09)], 0.35),
      (18.63, 19.35, [("Six blocks.", 18.63, 19.35)], 0.27),
      (19.72, 20.54, [("Five moves.", 19.72, 20.54)], 0.31),
      (20.85, 21.83, [("One transfer function.", 20.85, 21.83)], 0.0)]
spans = lambda segs: np.concatenate([x_[int(a * sr):int(c * sr)] for x_, S in segs for _, a, c in S])
rms = lambda v: np.sqrt(np.mean(v ** 2))
HS = [(t, a / K, c / K) for t, a, c in HU[0][2]]
g = rms(np.concatenate([b[int(a * sr):int(c * sr)] for a, c, S, _ in BU for _, a, c in S])) / rms(np.concatenate([h[int(a * sr):int(c * sr)] for _, a, c in HS])); h = h * g
print("hook gain", round(20 * np.log10(g), 2), "dB")
N = int((2.90 + 24) * sr); out = np.zeros(N); segs = []
def put(x, a, c, at, S, scale=1.0):
    p = int(0.03 * sr); q = int(0.05 * sr); i0 = int(a * sr) - p; i1 = int(c * sr) + q
    s = x[i0:i1].copy(); f = int(0.012 * sr); s[:f] *= np.linspace(0, 1, f); s[-f:] *= np.linspace(1, 0, f)
    j = int(round((at - p / sr) * sr)); out[j:j + len(s)] += s
    for t, sa, sc in S: segs.append((t, round(at + (sa - a) / scale, 3), round(at + (sc - a) / scale, 3)))
a0, a1, S0 = HU[0]; put(h, a0 / K, a1 / K, 0.08, [(t, x / K, y / K) for t, x, y in S0], 1.0)
cur = 2.90
for a, c, S, gap in BU:
    put(b, a, c, cur, S); cur += (c - a) + gap
end = cur - BU[-1][3] + 0.05; out = out[:int(end * sr)]
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
