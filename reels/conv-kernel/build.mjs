// CONVOLUTION, WIDER KERNEL. Input: one rectangular pulse of height 1 on [0, 1]. Kernel: box of width w and area 1 (height 1/w on [0, w]). Knob w = 0.2 * 15^p: 0.2 -> 3.
// y(t) = (x * h)(t) = (1/w) |[t - w, t] n [0, 1]| = (clamp(t, 0, 1) - clamp(t - w, 0, 1)) / w. Output support [0, 1 + w] (width 1 + w), plateau height 1 for w <= 1, peak 1/w for w > 1; area 1 always (area x = 1, area h = 1).
// Verified: the closed form equals a numerical convolution (dt = 1e-3, Riemann sum of x(tau) h(t - tau)) at 9 widths, max error < 2e-3; area of y = 1; peak = min(1, 1/w); support = 1 + w.
import { build, glass } from "../_liquid/page.mjs";
const cl = (v) => Math.min(1, Math.max(0, v));
const yC = (w, t) => (cl(t) - cl(t - w)) / w;
let worst = 0, aw = 0;
for (const w of [0.2, 0.35, 0.6, 1.0, 1.4, 1.9, 2.4, 3.0, 0.8]) {
  const dt = 2e-4; let area = 0, pk = 0, lo = 9, hi = -9;
  for (let t = -0.5; t < 4.5; t += 0.01) { let s = 0; for (let tau = dt / 2; tau < 1; tau += dt) { const u = t - tau; if (u >= 0 && u < w) s += (1 / w) * dt; } worst = Math.max(worst, Math.abs(s - yC(w, t))); }
  for (let t = -0.5; t < 4.5; t += 1e-3) { const v = yC(w, t); area += v * 1e-3; pk = Math.max(pk, v); if (v > 1e-9) { lo = Math.min(lo, t); hi = Math.max(hi, t); } }
  aw = Math.max(aw, Math.abs(area - 1)); if (Math.abs(pk - Math.min(1, 1 / w)) > 2e-3) throw new Error("peak " + w + " " + pk); if (Math.abs((hi - lo) - (1 + w)) > 3e-3) throw new Error("support " + w + " " + (hi - lo));
}
if (worst > 2.5e-3) throw new Error("numerical convolution " + worst); if (aw > 2e-3) throw new Error("area " + aw);
console.log(`maths ok: closed form = numerical convolution (max error ${worst.toExponential(1)}); area of y = 1 (max deviation ${aw.toExponential(1)}); peak = min(1, 1/w); support width = 1 + w at 9 widths from 0.2 to 3`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same pulse. Wider kernel. (convolution)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
