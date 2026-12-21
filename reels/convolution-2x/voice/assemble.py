#!/usr/bin/env python3
"""convolution-2x voice: energetic hook (h1, atempo 1.2) + calm body units re-placed with explicit gaps, level matched. First body unit at take 3.0."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("body.wav"); d, _ = rd("d2.wav")
HS = [("Same input.", 0.208, 0.72), ("Make the kernel twice as fast.", 0.93, 2.57)]     # hookf speech spans (checked below)
BU = [("One pulse goes into both systems.", 0.18, 2.04, 0.8, "b"), ("Flip the kernel, slide it across, and sum the overlap.", 2.51, 5.9, 0.95, "b"),
      ("The slow kernel remembers, so its output climbs higher.", 6.35, 9.55, 0.95, "b"), ("The fast one forgets. It keeps about half the peak, and it fades twice as fast.", 0.0, 5.09, 1.0, "d"),
      ("Kernel speed sets the memory.", 13.94, 15.34, 0.0, "b")]
rms = lambda v: np.sqrt(np.mean(v ** 2))
ref = rms(np.concatenate([b[int(a * sr):int(c * sr)] for _, a, c, _, sc in BU if sc == 'b']))
d = d * (ref / rms(d[int(0.1 * sr):int(5.0 * sr)])); SRC = {'b': b, 'd': d}
g = ref / rms(h[int(HS[0][1] * sr):int(HS[1][2] * sr)]); h = h * g
out = np.zeros(int(40 * sr)); segs = []
def put(x, a, c, at):
    p = int(0.03 * sr); q = int(0.05 * sr); i0 = max(0, int(a * sr) - p); i1 = int(c * sr) + q
    s = x[i0:i1].copy(); f = int(0.012 * sr); s[:f] *= np.linspace(0, 1, f); s[-f:] *= np.linspace(1, 0, f)
    j = int(round((at - p / sr) * sr)); out[j:j + len(s)] += s
put(h, HS[0][1], HS[1][2], 0.08)
for t, a, c in HS: segs.append((t, round(0.08 + a - HS[0][1], 3), round(0.08 + c - HS[0][1], 3)))
cur = 3.0
for t, a, c, gap, sc in BU:
    put(SRC[sc], a, c, cur); segs.append((t, round(cur, 3), round(cur + c - a, 3))); cur += (c - a) + gap
end = cur + 0.05; out = out[:int(end * sr)]
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
