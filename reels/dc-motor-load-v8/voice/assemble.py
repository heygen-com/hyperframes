#!/usr/bin/env python3
"""dc-motor-load voice: energetic hook (atempo 1.2, three phrases) + calm body units re-placed with explicit gaps. Writes take.wav and segs.json."""
import json, wave, numpy as np
def rd(p):
    w = wave.open(p); return np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64) / 32768, w.getframerate()
h, sr = rd("hookf.wav"); b, _ = rd("body.wav"); s12, _ = rd("s12.wav"); K = 1.2
HS = [("Same motor.", 0.26, 0.88), ("Add a load.", 1.12, 1.64), ("Watch the current jump.", 1.84, 2.78)]
# (unit audio span, gap after, [(text, a, c)] sub-segments inside)
BU = [((0.20, 1.16), 0.45, [("Same twelve volts.", 0.20, 1.16)]),
      ((2.30, 3.77), 0.45, [("The load slows the rotor.", 2.30, 3.77)]),
      ((4.32, 6.69), 0.45, [("A slower rotor makes less back EMF.", 4.32, 6.69)]),
      ((7.48, 11.34), 0.40, [("Current is supply minus back EMF,", 7.48, 10.08), ("over resistance.", 10.27, 11.34)]),
      ((11.64, 14.46), 0.40, [("So less back EMF means more current.", 11.64, 14.46)]),
      ((15.03, 16.93), 0.30, [("Torque is k times current:", 15.03, 16.93)]),
      ((17.39, 19.24), 0.0, [("the motor draws what the load demands.", 17.39, 19.24)])]
rms = lambda v: np.sqrt(np.mean(v ** 2))
g = rms(np.concatenate([b[int(a * sr):int(c * sr)] for u, _, _ in BU for a, c in [u]])) / rms(h[int(HS[0][1] / K * sr):int(HS[-1][2] / K * sr)]); h = h * g
print("hook gain", round(20 * np.log10(g), 2), "dB")
out = np.zeros(int((3.05 + 26) * sr)); segs = []
def put(x, a, c, at):
    p = int(0.03 * sr); q = int(0.05 * sr); i0 = int(a * sr) - p; i1 = int(c * sr) + q
    s = x[i0:i1].copy(); f = int(0.012 * sr); s[:f] *= np.linspace(0, 1, f); s[-f:] *= np.linspace(1, 0, f)
    j = int(round((at - p / sr) * sr)); out[j:j + len(s)] += s
put(h, HS[0][1] / K, HS[-1][2] / K, 0.08)
for t, a, c in HS: segs.append((t, round(0.08 + (a - HS[0][1]) / K, 3), round(0.08 + (c - HS[0][1]) / K, 3)))
cur = 3.05
for ui, ((a, c), gap, subs) in enumerate(BU):
    if ui == 1: cur = 4.68                      # pull "The load slows the rotor." forward 0.45 s
    src = b
    if ui == 0:
        src = s12 * (rms(b[int(2.3 * sr):int(3.77 * sr)]) / rms(s12[int(0.2 * sr):int(1.16 * sr)]))
    put(src, a, c, cur)
    for t, sa, sc in subs: segs.append((t, round(cur + sa - a, 3), round(cur + sc - a, 3)))
    cur += (c - a) + gap
end = cur + 0.05; out = out[:int(end * sr)]
w = wave.open("take.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes((np.clip(out, -1, 1) * 32767).astype(np.int16).tobytes()); w.close()
json.dump({"take": "take.wav", "len": round(len(out) / sr, 3), "segs": segs}, open("segs.json", "w"), indent=1)
print(round(len(out) / sr, 3)); [print(x) for x in segs]
