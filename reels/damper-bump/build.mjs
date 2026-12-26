// SUSPENSION DAMPER KNOB. Quarter car: m = 250 kg, k = 16 kN/m (wn = 8 rad/s, 1.27 Hz), passive damper c in parallel: m x'' = c (u' - x') + k (u - x), road u = 5 cm step ("same bump").
// X/U = (2 z wn s + wn^2) / (s^2 + 2 z wn s + wn^2), c = 2 z m wn = 4000 z N s/m. Knob c: 400 -> 4000 N s/m (z 0.1 -> 1.0). Normalised step response y = x / 5 cm:
//   z < 1: y = 1 - e^{-z wn t} (cos wd t - (z wn / wd) sin wd t);  z = 1: y = 1 - e^{-wn t} (1 - wn t).  (The damper's zero is included: it is NOT a pure second-order response.)
// Verified: closed form = RK4 of the real mass-spring-damper ODE (x'' = (-c x' + k (1 - x)) / m with the momentum jump x'(0+) = c/m) for z = 0.1 ... 1.0, max error < 1e-9; overshoot values printed, from the numerical maximum;
// the claim "ringing dies out" is measured as the settling time to +-5 % of the bump.
import { build, glass } from "../_liquid/page.mjs";
const WN = 8, M = 250, K = 16000;
const yS = (z, t) => { if (Math.abs(z - 1) < 1e-9) return 1 - Math.exp(-WN * t) * (1 - WN * t); const wd = WN * Math.sqrt(1 - z * z), a = z * WN; return 1 - Math.exp(-a * t) * (Math.cos(wd * t) - (a / wd) * Math.sin(wd * t)); };
let maxe = 0;
for (const z of [0.1, 0.2, 0.3, 0.5, 0.7, 0.9, 1.0]) {
  const c = 2 * z * M * WN; let x = 0, v = c / M; const h = 1e-5, f = (x, v) => [v, (-c * v + K * (1 - x)) / M];
  for (let n = 0; n <= 300000; n++) { const t = n * h; if (n % 3000 === 0) maxe = Math.max(maxe, Math.abs(x - yS(z, t)));
    const k1 = f(x, v), k2 = f(x + h / 2 * k1[0], v + h / 2 * k1[1]), k3 = f(x + h / 2 * k2[0], v + h / 2 * k2[1]), k4 = f(x + h * k3[0], v + h * k3[1]);
    x += h / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); v += h / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]); }
}
if (maxe > 1e-8) throw new Error("closed form vs RK4 " + maxe);
const stat = (z) => { let m = 0, last = 0; for (let n = 0; n <= 100000; n++) { const t = n * 1e-4, v = yS(z, t); if (v > m) m = v; if (Math.abs(v - 1) > 0.05) last = t; } return { ov: m - 1, ts: last }; };
const rows = [0.1, 0.3, 0.5, 0.7, 1.0].map((z) => { const s = stat(z); return `z=${z}: overshoot ${(100 * s.ov).toFixed(1)} % (${(5 * s.ov).toFixed(1)} cm), settles to 5 % at ${s.ts.toFixed(2)} s`; });
const s01 = stat(0.1), s1 = stat(1.0); if (!(s01.ov > 0.5 && s1.ov < 0.15 && s01.ts > 2 * s1.ts)) throw new Error("claim");
console.log(`maths ok: closed form = RK4 of the mass-spring-damper (max error ${maxe.toExponential(1)}); ${rows.join("; ")}`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same bump. Turn the damper. (suspension)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
