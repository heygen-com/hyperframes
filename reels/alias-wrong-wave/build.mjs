// SAME SINE, FEWER SAMPLES, WRONG WAVE. f0 = 1 kHz, amplitude 1. The knob is the sample rate fs: 12 kHz -> 1.2 kHz (log sweep, fs = 12000 * 0.1^p). The samples are x[n] = sin(2 pi f0 n / fs).
// Ideal reconstruction through those samples is the sine of the alias frequency fa = f0 - m fs, m = round(f0 / fs), |fa| <= fs / 2 (sign kept: the alias can be inverted). For fs > 2 f0 it is f0 itself.
// Verified here: the samples of the 1 kHz sine and of the sine at fa agree to 1e-9 (100 samples) at 400 values of fs; fa = f0 above fs = 2 kHz; fa = -200 Hz at fs = 1.2 kHz.
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const F0 = 1000;
const alias = (fs_) => { const m = Math.round(F0 / fs_); return F0 - m * fs_; };
let maxe = 0;
for (let k = 0; k < 400; k++) {
  const fs_ = 12000 * Math.pow(0.1, k / 399), fa = alias(fs_);
  if (Math.abs(fa) > fs_ / 2 + 1e-9) throw new Error("alias outside Nyquist band at fs=" + fs_);
  for (let n = 0; n < 100; n++) { const t = n / fs_; maxe = Math.max(maxe, Math.abs(Math.sin(2 * Math.PI * F0 * t) - Math.sin(2 * Math.PI * fa * t))); }
  if (fs_ > 2 * F0 + 1e-6 && Math.abs(fa - F0) > 1e-6) throw new Error("fa should be f0 above 2 f0, fs=" + fs_);
}
if (maxe > 2e-9) throw new Error("alias samples differ " + maxe);
if (Math.abs(alias(1200) + 200) > 1e-9 || Math.abs(alias(1500) + 500) > 1e-9 || Math.abs(alias(1999) + 999) > 1e-9) throw new Error("known aliases");
const p2 = Math.log(12000 / 2000) / Math.log(10);          // p where fs = 2 f0 (fs = 12000 * 0.1^p): 0.778
console.log(`maths ok: samples of the 1 kHz sine equal samples of the sine at fa = f0 - round(f0/fs) fs (max difference ${maxe.toExponential(1)}) at 400 values of fs from 12 kHz to 1.2 kHz; fa = f0 for fs > 2 kHz; fs = 1.5 kHz -> -500 Hz; fs = 1.2 kHz -> -200 Hz`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35, x2: +(p2).toFixed(4) };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same sine. Fewer samples. Wrong wave.", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
