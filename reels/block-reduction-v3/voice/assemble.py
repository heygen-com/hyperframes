#!/usr/bin/env python3
"""v2 voice: energetic hook take (atempo 1.08) + calm body take, cut into units and re-placed with explicit gaps (no cutting inside a unit).
Hook speech starts at take time 0.08 (video 0.18 s, LEAD 0.1 s); 'Watch.' starts at 2.90 (video 3.0 s). Writes take.wav and segs.json."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("body.wav"); K = 1.08
# units: (a, b, [(text, a, b)...], gap after)
HU = [(0.27, 2.30, [("All of this...", 0.27, 0.93), ("is just", 1.09, 1.55), ("ONE block.", 1.72, 2.30)])]
BU = [(0.21, 0.74, [("Watch.", 0.21, 0.74)], 0.30),
      (1.31, 2.94, [("Parallel blocks add:", 1.31, 2.94)], 0.25),
      (3.19, 5.10, [("G3 plus G4.", 3.19, 5.10)], 1.00),
      (5.68, 9.43, [("A feedback loop becomes", 5.68, 7.12), ("G over 1 plus GH.", 7.12, 9.43)], 1.00),
      (10.07, 11.59, [("Series blocks multiply.", 10.07, 11.59)], 1.00),
      (12.29, 14.02, [("Close the outer loop", 12.29, 13.30), ("the same way.", 13.33, 14.02)], 1.10),
      (14.58, 15.36, [("Six blocks.", 14.58, 15.36)], 0.35),
      (15.61, 16.85, [("One transfer function.", 15.61, 16.85)], 0.0)]
spans = lambda segs: np.concatenate([x_[int(a * sr):int(c * sr)] for x_, S in segs for _, a, c in S])
rms = lambda v: np.sqrt(np.mean(v ** 2))
HS = [(t, a / K, c / K) for t, a, c in HU[0][2]]
g = rms(np.concatenate([b[int(a * sr):int(c * sr)] for a, c, S, _ in BU for _, a, c in S])) / rms(np.concatenate([h[int(a * sr):int(c * sr)] for _, a, c in HS])); h = h * g
print("hook gain", round(20 * np.log10(g), 2), "dB")
N = int((2.90 + 18.5) * sr); out = np.zeros(N); segs = []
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
