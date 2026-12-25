// INDUCTION MOTOR, SLOW IT DOWN 5 %. Per-phase equivalent circuit (magnetising branch neglected): V = 230 V (400 V line, star), f = 50 Hz, 4 poles (ns = 1500 rpm),
// R1 = 0.3 Ohm, R2' = 0.4 Ohm, X1 + X2' = 1.2 Ohm. T = 3 I2^2 (R2'/s) / ws,  ws = 2 pi ns / 60,  I2 = V / ((R1 + R2'/s) + j X).
// The claim "slow it down 5 %, torque triples" is checked HERE for the model: rated point s = 2 % (1470 rpm), speed lowered by 5 % of that speed -> 1396.5 rpm (s = 6.9 %).
// Verified: closed form T(s) = 3 V^2 (R2/s) / (ws ((R1 + R2/s)^2 + X^2)) equals the complex-impedance computation at 600 slips; peak torque at s_max = R2 / sqrt(R1^2 + X^2) (numerical maximum equals it);
// torque ratio T(1396.5 rpm)/T(1470 rpm) is printed and must be within [2.9, 3.3]; T(1470) ~ 49 N m, T(1396.5) ~ 153 N m.
import { build, glass } from "../_liquid/page.mjs";
const V = 230, NS = 1500, WS = 2 * Math.PI * NS / 60, R1 = 0.3, R2 = 0.4, X = 1.2;
//T-BEGIN
const torque = (n) => { const s = (1500 - n) / 1500; if (s <= 0) return 0; const r = 0.4 / s; return 3 * 230 * 230 * r / ((2 * Math.PI * 1500 / 60) * ((0.3 + r) * (0.3 + r) + 1.2 * 1.2)); };
//T-END
const Tz = (n) => { const s = (NS - n) / NS; const re = R1 + R2 / s, im = X, I2 = V / Math.hypot(re, im); return 3 * I2 * I2 * (R2 / s) / WS; };
let worst = 0;
for (let k = 1; k < 600; k++) { const n = k * 2.5; worst = Math.max(worst, Math.abs(torque(n) - Tz(n))); }
if (worst > 1e-9) throw new Error("closed form " + worst);
let best = 0, bn = 0; for (let n = 1; n < 1500; n += 0.01) { const t = torque(n); if (t > best) { best = t; bn = n; } }
const smax = R2 / Math.hypot(R1, X); if (Math.abs(bn - NS * (1 - smax)) > 0.05) throw new Error("peak position " + bn + " vs " + NS * (1 - smax));
const n1 = 1470, n2 = n1 * 0.95, T1 = torque(n1), T2 = torque(n2), ratio = T2 / T1;
if (ratio < 2.9 || ratio > 3.3) throw new Error("ratio " + ratio);
console.log(`maths ok: closed form = complex-impedance torque (max diff ${worst.toExponential(1)} N m); peak ${best.toFixed(1)} N m at ${bn.toFixed(0)} rpm (s_max = ${smax.toFixed(3)}); T(1470 rpm, s = 2 %) = ${T1.toFixed(1)} N m; T(${n2} rpm, s = ${(100 * (1 - n2 / NS)).toFixed(1)} %) = ${T2.toFixed(1)} N m; ratio = ${ratio.toFixed(2)} (x3.1: the claim holds in this model)`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Slow it down 5%. Torque triples. (induction motor)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
