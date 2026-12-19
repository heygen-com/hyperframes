#!/usr/bin/env python3
"""Hook take (energetic) + 0.35 s + body take (calm), silence-only edits: hook pauses -> 0.14 s, body pauses longer than 0.32 s -> 0.32 s
(the middle of each pause is removed with a 30 ms equal-power crossfade inside the silence). Level-matched on speech RMS.
Writes take.wav and segs.json (each spoken segment, take.wav time)."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hook.wav"); b, _ = rd("body.wav")
HS = [("Six blocks.", 0.23, 1.07), ("Two loops.", 1.21, 1.89), ("Watch them become one.", 2.15, 3.37)]
BS = [("Move one:", 0.29, 1.24), ("parallel blocks add.", 1.43, 2.98), ("G3 plus G4.", 3.33, 4.98),
      ("Move two:", 5.68, 6.64), ("a feedback loop becomes", 6.76, 8.17), ("G over 1 plus GH.", 8.29, 10.48), ("Here,", 10.91, 11.34), ("G2 with H1.", 11.56, 13.11),
      ("Move three:", 13.77, 14.41), ("series blocks multiply.", 14.80, 16.29),
      ("Move four:", 16.94, 17.55), ("close the outer loop", 17.95, 19.80), ("the same way,", 20.01, 20.77), ("with H2.", 21.50, 22.39),
      ("Six blocks,", 22.63, 23.82), ("one transfer function.", 24.48, 25.50), ("Parallel adds.", 25.79, 26.95), ("Series multiplies.", 27.36, 28.0),
      ("Feedback divides", 28.0, 28.5), ("by one plus the loop gain.", 28.54, 29.83)]
rms = lambda x, S: np.sqrt(np.mean(np.concatenate([x[int(a * sr):int(c * sr)] for _, a, c in S]) ** 2))
g = rms(b, BS) / rms(h, HS); h = h * g; print("hook gain", round(20 * np.log10(g), 2), "dB")
def tighten(x, S, a0, a1, maxp):
    """keep [a0, a1]; every gap between segments longer than maxp loses its middle. Returns signal and the time map."""
    n = int(0.03 * sr); out = np.zeros(0); cuts = []        # cuts: (orig time, removed seconds so far after it)
    pieces = []; t = a0
    for (s1, _, e1), (s2, b2, _) in zip(S[:-1], S[1:]):
        gap = b2 - e1
        if gap > maxp:
            m0 = e1 + (maxp) / 2; m1 = b2 - maxp / 2; pieces.append((t, m0)); cuts.append((m1, m1 - m0)); t = m1
    pieces.append((t, a1))
    for k, (p0, p1) in enumerate(pieces):
        seg = x[int(p0 * sr):int(p1 * sr)].copy()
        if k == 0: out = seg; continue
        xf = out[-n:] * np.cos(np.linspace(0, np.pi / 2, n)) + seg[:n] * np.sin(np.linspace(0, np.pi / 2, n))
        out = np.concatenate([out[:-n], xf, seg[n:]])
    def tm(t0):
        r = t0 - a0
        for k, (c, d) in enumerate(cuts):
            if t0 >= c: r -= d + n / sr
        return r
    f = int(0.02 * sr); out[:f] *= np.linspace(0, 1, f); out[-f:] *= np.linspace(1, 0, f)
    return out, tm
H, hm = tighten(h, HS, 0.18, 3.50, 0.14); B, bm = tighten(b, BS, 0.20, 30.05, 0.32)
GAP = 0.35; out = np.concatenate([H, np.zeros(int(GAP * sr)), B]); ob = len(H) / sr + GAP
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
segs = [(s, round(hm(a), 3), round(hm(c), 3)) for s, a, c in HS] + [(s, round(ob + bm(a), 3), round(ob + bm(c), 3)) for s, a, c in BS]
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
