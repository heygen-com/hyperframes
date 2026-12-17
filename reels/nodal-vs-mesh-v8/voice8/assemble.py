#!/usr/bin/env python3
"""v8 voice: the energetic hook take (line 1) + 0.40 s + the calm body take (lines 2-6, corrected line 2), level-matched, silence-only edits.
Writes take.wav and segs.json: every spoken segment (silencedetect, -40 dB, 0.12 s) in take.wav time, with the script text it carries."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hook.wav"); b, _ = rd("body.wav")
HS = [("Mesh needs three equations.", 0.22, 1.83), ("Nodal needs one.", 1.99, 3.10)]
BS = [("Mesh:", 0.25, 0.76), ("each loop adds all its resistors, minus each shared one times its neighbour's current, equals its source.", 1.23, 6.48),
      ("Three loops,", 6.78, 7.75), ("three", 8.20, 8.90), ("equations,", 9.15, 9.97), ("solved together:", 10.20, 10.93), ("V is six volts.", 11.23, 12.61),
      ("Nodal:", 13.09, 13.52), ("every current leaving the top node adds to zero.", 13.98, 16.63), ("One equation.", 16.95, 17.60), ("V is six volts.", 17.97, 19.25),
      ("Count before you solve.", 19.60, 21.05), ("Here,", 21.28, 21.60), ("one beats three.", 21.78, 22.57)]
rms = lambda x, S: np.sqrt(np.mean(np.concatenate([x[int(a * sr):int(c * sr)] for _, a, c in S]) ** 2))
g = rms(b, BS) / rms(h, HS); h = h * g; print("hook gain", round(20 * np.log10(g), 2), "dB")
def cut(x, a, c):
    y = x[int(a * sr):int(c * sr)].copy(); n = int(0.02 * sr); y[:n] *= np.sin(np.linspace(0, np.pi / 2, n)); y[-n:] *= np.cos(np.linspace(0, np.pi / 2, n)); return y
H0, H1, B0, B1, GAP = 0.16, 3.16, 0.19, 22.66, 0.40
out = np.concatenate([cut(h, H0, H1), np.zeros(int(GAP * sr)), cut(b, B0, B1)])
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
ob = (H1 - H0) + GAP - B0
segs = [(s, round(a - H0, 3), round(c - H0, 3)) for s, a, c in HS] + [(s, round(a + ob, 3), round(c + ob, 3)) for s, a, c in BS]
# split the long line-2 sentence at its clause starts: the quietest 20 ms within +-0.25 s of the character-fraction estimate
def quiet(t):
    best = None
    for c in np.arange(t - 0.25, t + 0.25, 0.01):
        e = np.sqrt(np.mean(out[int(c * sr):int((c + 0.02) * sr)] ** 2)); best = min(best or (e, c), (e, c))
    return round(best[1] + 0.01, 3)
s, a, c = segs[3]; parts = ["each loop adds all its resistors,", "minus each shared one", "times its neighbour's current,", "equals its source."]
L = sum(len(p) + 1 for p in parts); acc = 0; t0 = a; sub = []
for k, p in enumerate(parts):
    acc += len(p) + 1; t1 = c if k == 3 else quiet(a + (c - a) * acc / L); sub.append((p, t0, t1)); t0 = t1
segs = segs[:3] + sub + segs[4:]
k = [x[0] for x in segs].index("every current leaving the top node adds to zero."); s, a, c = segs[k]
tm = quiet(a + (c - a) * 22 / 49); segs = segs[:k] + [("every current leaving", a, tm), ("the top node adds to zero.", tm, c)] + segs[k + 1:]
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
