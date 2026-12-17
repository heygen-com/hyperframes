"""v7 hook: drop the weak opener "One circuit." from the one-take voice (take_edit.wav) so the reel opens on
"Mesh needs three equations." Cut in the silent pause at C (keeps the breath into "Mesh"), 10 ms fade-in; nothing else touched."""
import json, wave, numpy as np
C = 0.98
w = wave.open("take_edit.wav"); sr = w.getframerate(); x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float64)
y = x[int(round(C * sr)):].copy(); n = int(0.010 * sr); y[:n] *= np.linspace(0, 1, n)
o = wave.open("take_hook.wav", "wb"); o.setnchannels(1); o.setsampwidth(2); o.setframerate(sr); o.writeframes(np.round(y).astype(np.int16).tobytes()); o.close()
L = json.load(open("lines_v6.json"))
l1 = L["lines"][0]
L["lines"][0] = {"start": 0.0, "dur": round(l1["dur"] - C, 3), "pauses": [[round(a - C, 3), round(b - C, 3)] for a, b in l1["pauses"][1:]]}
for l in L["lines"][1:]: l["start"] = round(l["start"] - C, 3)
L["take"] = "take_hook.wav"; L["len"] = round(len(y) / sr, 3); L["cut"] = C
json.dump(L, open("lines.json", "w"), indent=1); print(L["len"], L["lines"][0], [l["start"] for l in L["lines"]])
