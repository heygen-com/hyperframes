#!/usr/bin/env python3
"""Hook take (energetic) + 0.35 s + body take (calm), silence-only edits: hook pauses -> 0.14 s, body pauses longer than 0.32 s -> 0.32 s
(the middle of each pause is removed with a 30 ms equal-power crossfade inside the silence). Level-matched on speech RMS.
Writes take.wav and segs.json (each spoken segment, take.wav time)."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hook.wav"); b, _ = rd("body.wav")
HS = [("Same wheel.", 0.24, 0.93), ("Same speed.", 1.12, 2.01), ("So why does this one spin backwards?", 2.19, 3.90)]
BS = [("The wheel turns nine times a second.", 0.26, 2.63), ("Camera B takes only ten pictures a second.", 3.17, 5.49),
      ("Between pictures it turns 324 degrees.", 6.07, 9.23), ("Almost a full turn.", 9.57, 10.58), ("Your eye sees 36 degrees back.", 11.11, 13.13),
      ("That's", 13.46, 13.91), ("aliasing.", 14.12, 14.77), ("Sample slower than twice the frequency,", 15.24, 17.21), ("and fast turns slow,", 17.40, 18.74),
      ("or even backwards.", 18.91, 19.91), ("At nine pictures a second,", 20.37, 21.64), ("it freezes.", 21.93, 22.59), ("Rule:", 23.11, 23.49),
      ("sample faster than twice the frequency.", 23.68, 25.95)]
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
H, hm = tighten(h, HS, 0.18, 3.98, 0.14); B, bm = tighten(b, BS, 0.20, 26.05, 0.32)
GAP = 0.35; out = np.concatenate([H, np.zeros(int(GAP * sr)), B]); ob = len(H) / sr + GAP
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
segs = [(s, round(hm(a), 3), round(hm(c), 3)) for s, a, c in HS] + [(s, round(ob + bm(a), 3), round(ob + bm(c), 3)) for s, a, c in BS]
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
