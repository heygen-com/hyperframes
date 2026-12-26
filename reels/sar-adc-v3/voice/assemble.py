#!/usr/bin/env python3
"""sar-adc voice: energetic hook take (atempo 1.15) + calm body take, cut into units re-placed with explicit gaps (nothing cut inside a unit).
Hook speech starts at take 0.08 (video 0.18 s with LEAD 0.1 s); the first body unit starts at 3.05. Writes take.wav and segs.json."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("body.wav"); rs1, _ = rd("rs1.wav"); K = 1.15
HS = [("Two hundred fifty five steps...", 0.243, 1.796), ("or eight?", 2.167, 2.627)]
BU = [("Same voltage.", 0.19, 0.94, 0.45), ("Left counts up.", 1.52, 2.28, 0.5), ("The right side guesses the middle.", 0.265, 1.834, 0.5),
      ("Above one point two eight volts?", 4.53, 6.34, 0.35), ("Yes, keep.", 6.69, 7.56, 0.5), ("Above one point nine two?", 8.16, 9.92, 0.35),
      ("No, clear.", 10.36, 11.42, 0.5), ("Each guess halves the range.", 12.08, 13.79, 0.35), ("Eight guesses, eight bits:", 14.31, 15.78, 0.35),
      ("One seventy three.", 16.36, 17.25, 0.55), ("One point seven three volts.", 18.04, 19.48, 0.7), ("Log two of two fifty six is eight.", 20.0, 22.18, 0.0)]
rms = lambda v: np.sqrt(np.mean(v ** 2))
g = rms(np.concatenate([b[int(a * sr):int(c * sr)] for _, a, c, _ in BU])) / rms(np.concatenate([h[int(a / K * sr):int(c / K * sr)] for _, a, c in HS])); h = h * g
print("hook gain", round(20 * np.log10(g), 2), "dB")
out = np.zeros(int((3.05 + 26) * sr)); segs = []
def put(x, a, c, at):
    p = int(0.03 * sr); q = int(0.05 * sr); i0 = int(a * sr) - p; i1 = int(c * sr) + q
    s = x[i0:i1].copy(); f = int(0.012 * sr); s[:f] *= np.linspace(0, 1, f); s[-f:] *= np.linspace(1, 0, f)
    j = int(round((at - p / sr) * sr)); out[j:j + len(s)] += s
# hook: one unit 0.243..2.627 (scaled), with its internal pause
put(h, HS[0][1] / K, HS[1][2] / K, 0.08)
for t, a, c in HS: segs.append((t, round(0.08 + (a - HS[0][1]) / K, 3), round(0.08 + (c - HS[0][1]) / K, 3)))
cur = 3.05
bodyrms = np.sqrt(np.mean(b[int(2.82 * sr):int(3.88 * sr)] ** 2)); rsg = bodyrms / np.sqrt(np.mean(rs1[int(0.265 * sr):int(1.834 * sr)] ** 2)); rs1 = rs1 * rsg
for t, a, c, gap in BU:
    put(rs1 if t.startswith("The right side") else b, a, c, cur); segs.append((t, round(cur, 3), round(cur + c - a, 3))); cur += (c - a) + gap
end = cur - 0 + 0.05; out = out[:int(end * sr)]
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
