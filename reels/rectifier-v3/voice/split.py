#!/usr/bin/env python3
"""Caption chunks: split long phrases at given words; the split time is the quietest 20 ms frame of take.wav within +-0.25 s of the
character-fraction estimate (a syllable gap). Writes caps.json [[text, start, end], ...]."""
import json, wave, numpy as np
P = json.load(open("phrases.json"))["phrases"]
w = wave.open("take.wav"); sr = w.getframerate(); x = np.frombuffer(w.readframes(w.getnframes()), np.int16) / 32768
SPLIT = {"Two loads. Completely different output.": ["Two loads.", "Completely different output."],
         "and the output rides the highest line voltage.": ["and the output rides", "the highest line voltage."],
         "and the average voltage falls with cos α.": ["and the average voltage", "falls with cos α."],
         "Past sixty degrees, the voltage even dips below zero,": ["Past sixty degrees,", "the voltage even dips", "below zero,"],
         "Swap the inductor for a capacitor:": ["Swap the inductor", "for a capacitor:"],
         "and the current arrives in sharp spikes.": ["and the current arrives", "in sharp spikes."]}
def quiet(t):
    best = None
    for c in np.arange(t - 0.25, t + 0.25, 0.01):
        e = np.sqrt(np.mean(x[int(c * sr):int((c + 0.02) * sr)] ** 2))
        if best is None or e < best[0]: best = (e, c + 0.01)
    return best[1]
caps = []
for s, a, b in P:
    parts = SPLIT.get(s, [s]); L = sum(len(p) + 1 for p in parts); acc = 0; t0 = a
    for k, p in enumerate(parts):
        acc += len(p) + 1
        t1 = b if k == len(parts) - 1 else round(quiet(a + (b - a) * acc / L), 3)
        caps.append([p, round(t0, 3), round(t1, 3)]); t0 = t1
json.dump(caps, open("caps.json", "w"), indent=0, ensure_ascii=False); [print(c) for c in caps]
