#!/usr/bin/env python3
"""trig-hexagon voice: energetic hook take (atempo 1.15) + calm body units re-placed with explicit gaps (nothing cut inside a unit); level-matched. First body unit at 3.35."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("body.wav"); ta, _ = rd("ta2.wav"); sb, _ = rd("sb2.wav"); K = 1.15
HS = [("Twenty seven trig identities...", 0.237, 1.843), ("one hexagon.", 2.042, 3.2)]
# (text, source, a, b, gap after)
BU = [("Draw a hexagon, with a one in the middle.", "b", 0.22, 2.69, 0.3), ("Opposite corners multiply to one.", "b", 3.56, 5.46, 0.8),
      ("Each corner equals the next one, over the one after.", "b", 6.48, 9.52, 0.3), ("Tangent is sine over cosine.", "ta", 0.27, 2.24, 0.35),
      ("Both directions, every corner.", "b", 12.66, 14.65, 0.6), ("Each corner is the product of its neighbors.", "b", 15.72, 17.81, 0.4),
      ("Sine is tangent times cosine.", "sb", 0.32, 2.64, 0.35), ("Every corner.", "b", 20.99, 21.63, 0.7),
      ("Shade a triangle: the top two, squared, add up to the bottom one, squared.", "b", 22.81, 28.02, 0.4),
      ("Twenty seven identities.", "b", 30.08, 31.38, 0.35), ("One drawing.", "b", 31.84, 32.47, 0.0)]
SRC = {"b": b, "ta": ta, "sb": sb}
rms = lambda v: np.sqrt(np.mean(v ** 2))
ref = rms(np.concatenate([b[int(a * sr):int(c * sr)] for _, s, a, c, _ in BU if s == "b"]))
for k, nm in (("ta", ta), ("sb", sb)): pass
ta = ta * (ref / rms(ta[int(0.27 * sr):int(2.24 * sr)])); sb = sb * (ref / rms(sb[int(0.32 * sr):int(2.64 * sr)])); SRC = {"b": b, "ta": ta, "sb": sb}
g = ref / rms(h[int(HS[0][1] / K * sr):int(HS[1][2] / K * sr)]); h = h * g
out = np.zeros(int((3.35 + 40) * sr)); segs = []
def put(x, a, c, at):
    p = int(0.03 * sr); q = int(0.05 * sr); i0 = int(a * sr) - p; i1 = int(c * sr) + q
    s = x[i0:i1].copy(); f = int(0.012 * sr); s[:f] *= np.linspace(0, 1, f); s[-f:] *= np.linspace(1, 0, f)
    j = int(round((at - p / sr) * sr)); out[j:j + len(s)] += s
put(h, HS[0][1] / K, HS[1][2] / K, 0.08)
for t, a, c in HS: segs.append((t, round(0.08 + (a - HS[0][1]) / K, 3), round(0.08 + (c - HS[0][1]) / K, 3)))
cur = 3.35
for t, s, a, c, gap in BU:
    put(SRC[s], a, c, cur); segs.append((t, round(cur, 3), round(cur + c - a, 3))); cur += (c - a) + gap
end = cur + 0.05; out = out[:int(end * sr)]
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
