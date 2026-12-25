// PWM LED, DUTY SWEEP at a fixed 1 kHz. Supply 5 V, the LED branch is switched fully on (5 V) or fully off (0 V): never any level in between. D = 10 % -> 90 %.
// The eye (and the LED's own light output, at constant on-current) responds to the average: Vavg = D * 5 V; brightness fraction = D. Modelled eye/thermal low-pass: tau = 50 ms (first order).
// Verified: (a) numerical mean of the 5 V pulse train over 1 s equals D*5 for 9 duty values (exactly, to 1e-3 V); (b) an RK4 of tau dy/dt = v - y over 1 s settles to D*5 with ripple p-p = 5 D (1-D)/(f tau) within 5 %; so the displayed
// level (D * 5 V) is what a 50 ms eye sees, and its flicker is <= 0.03 V (0.6 %) at 1 kHz.
import { build, glass } from "../_liquid/page.mjs";
const F = 1000, VS = 5, TAU = 0.05;
let worst = 0, wr = 0;
for (const D of [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
  const h = 1e-6, n = 1_000_000; let sum = 0, y = 0, lo = 9, hi = -9;
  for (let i = 0; i < n; i++) { const t = i * h, v = (i % 1000) < Math.round(D * 1000) ? VS : 0; sum += v; const k1 = (v - y) / TAU, k2 = (v - (y + h / 2 * k1)) / TAU; y += h * k2; if (t > 0.5) { lo = Math.min(lo, y); hi = Math.max(hi, y); } }
  const mean = sum / n; worst = Math.max(worst, Math.abs(mean - D * VS));
  const rip = VS * D * (1 - D) / (F * TAU); if (Math.abs((hi - lo) - rip) > 0.05 * rip + 1e-4) throw new Error("ripple " + D + " " + (hi - lo) + " " + rip);
  wr = Math.max(wr, hi - lo);
}
if (worst > 1e-3) throw new Error("mean " + worst);
console.log(`maths ok: mean of the 0/5 V pulse train = D x 5 V (max error ${worst.toExponential(1)} V over D = 0.1..0.9); 50 ms low-pass ripple <= ${wr.toFixed(3)} V p-p = 5D(1-D)/(f tau)`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Never less than 5 V. So why is it dim? (PWM)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
