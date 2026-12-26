// STRAIN GAUGE IN A WHEATSTONE BRIDGE. Quarter bridge: R = 350 Ohm fixed x3, gauge Rg = R (1 + x), x = dR/R knob 0 -> 0.2 % (gauge factor 2: strain 0 -> 1000 microstrain), excitation 5 V.
// Output Vout = V_B - V_A, V_A = Vex/2 (R2/(R1+R2) = 1/2), V_B = Vex Rg/(R + Rg) = Vex (1 + x)/(2 + x)  =>  Vout = Vex x / (4 + 2x) ~ Vex x / 4.
// Verified: closed form = nodal analysis (2x2 linear solve of the two node voltages) for 9 values of x; Vout at x = 0.2 % = 2.4975 mV (small-signal Vex x/4 = 2.5 mV, 0.1 % apart); node B voltage moves 2.5000 -> 2.5025 V;
// the node voltage change as a fraction of a 0-5 V scale is 0.05 %, while the bridge output is 2.5 mV of a +-5 mV scale (50 %).
import { build, glass } from "../_liquid/page.mjs";
const VEX = 5, R = 350;
const vb = (x) => VEX * (1 + x) / (2 + x), vout = (x) => VEX * x / (4 + 2 * x);
const solve = (x) => { const Rg = R * (1 + x), g = (r) => 1 / r; // nodal analysis, ground at the bottom: node A between R1 (to Vex) and R2 (to gnd); node B between R3 (to Vex) and Rg (to gnd)
  const vA = (g(R) * VEX) / (g(R) + g(R)), vB = (g(R) * VEX) / (g(R) + g(Rg)); return vB - vA; };
let worst = 0; for (const x of [0, 0.0005, 0.001, 0.0015, 0.002, 0.003, 0.005, 0.01, 0.02]) worst = Math.max(worst, Math.abs(vout(x) - solve(x)));
if (worst > 1e-12) throw new Error("nodal " + worst);
if (Math.abs(vout(0.002) - 2.4975e-3) > 1e-7) throw new Error("vout " + vout(0.002)); if (Math.abs(vb(0.002) - 2.5025) > 1e-4 || Math.abs(vb(0) - 2.5) > 1e-12) throw new Error("vb");
console.log(`maths ok: Vout = Vex x/(4+2x) equals nodal analysis (max diff ${worst.toExponential(1)} V); x = 0.2 %: Vout = ${(1e3 * vout(0.002)).toFixed(4)} mV (Vex x/4 = 2.5 mV); gauge node ${vb(0).toFixed(4)} -> ${vb(0.002).toFixed(4)} V = ${(100 * (vb(0.002) - vb(0)) / 5).toFixed(3)} % of a 5 V scale; strain = x/GF = 1000 microstrain at GF 2`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "0.2% change. Can you see it? (strain gauge bridge)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
