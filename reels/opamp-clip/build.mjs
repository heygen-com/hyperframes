// OP-AMP GAIN UNTIL THE RAILS STOP IT. Non-inverting amplifier, Rg = 1 kOhm, Rf swept 1 kOhm ... 9 kOhm (gain G = 1 + Rf/Rg = 2 ... 10), input 2 V peak sine (1 kHz), supply +-10 V.
// Output = clip(G * vin, +-10 V): linear while G * 2 V <= 10 V (G <= 5), flat tops beyond. Verified here with a real op-amp model: open-loop gain A = 1e5, vout = sat(A (v+ - v-)), v- = vout Rg / (Rg + Rf),
// solved by bisection at 200 time points for 9 values of Rf, compared with the drawn clip(G vin) (difference < 1e-3 relative to the unclipped amplitude).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const RG = 1e3, VP = 2, VR = 10, A = 1e5;
const real = (Rf, v) => { const b = RG / (RG + Rf); let lo = -VR, hi = VR; for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2, d = A * (v - b * m) - m; if (d > 0) lo = m; else hi = m; } return (lo + hi) / 2; };   // fixed point of vout = clamp(A (vin - b vout)) (monotone)
const drawn = (Rf, v) => Math.max(-VR, Math.min(VR, (1 + Rf / RG) * v));
let maxe = 0;
for (const Rf of [1e3, 2e3, 3e3, 4e3, 4.999e3, 5e3, 6e3, 8e3, 9e3]) for (let k = 0; k < 200; k++) { const v = VP * Math.sin(2 * Math.PI * k / 200); const e = Math.abs(real(Rf, v) - drawn(Rf, v)); maxe = Math.max(maxe, e / (1 + Rf / RG) / VP); }
if (maxe > 2e-4) throw new Error("op-amp model vs drawn: " + maxe);
const G = (Rf) => 1 + Rf / RG;
if (Math.abs(G(4e3) * VP - VR) > 1e-12) throw new Error("onset"); if (!(G(4.5e3) * VP > VR) || !(G(3.5e3) * VP < VR)) throw new Error("onset side");
console.log(`maths ok: vout = clip((1 + Rf/Rg) vin, +-10 V) equals the op-amp fixed point with A = 1e5 (worst relative difference ${maxe.toExponential(1)}) for Rf = 1..9 kOhm; clipping starts at G = 5 (Rf = 4 kOhm), at G = 10 the 20 V demand is flattened at +-10 V`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Gain up until the rails stop it (op-amp)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
