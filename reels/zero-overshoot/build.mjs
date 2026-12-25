// ADD ONE ZERO, SAME POLES. Base: T0(s) = 16 / (s + 4)^2 (double pole at -4, critically damped, no overshoot). With a zero at s = -z: T(s) = 16 (1 + s/z) / (s + 4)^2, SAME poles.
// Step response: y = g + g'/z, g = 1 - (1 + 4t) e^{-4t}, g' = 16 t e^{-4t}.  y - 1 = (16 t/z - 1 - 4 t) e^{-4t}: positive (overshoot) iff t (16/z - 4) > 1, i.e. only if z < 4.
// Knob: z = 10^(1 - p): 10 -> 1. Verified: closed form = RK4 of the transfer function (x1' = x2, x2' = u - 16 x1 - 8 x2, y = 16 x1 + (16/z) x2) for 9 values of z; overshoot is 0 for z >= 4 and > 0 for z < 4;
// peak overshoot at z = 2 is 13.5 % at t = 0.5 s (analytic), at z = 1 it is the numerically found max.
import { build, glass } from "../_liquid/page.mjs";
const yS = (z, t) => 1 - (1 + 4 * t) * Math.exp(-4 * t) + (16 * t / z) * Math.exp(-4 * t);
let maxe = 0;
for (const z of [10, 7, 5, 4.01, 4, 3, 2, 1.5, 1]) {
  let x1 = 0, x2 = 0; const h = 1e-4, f = (a, b) => [b, 1 - 16 * a - 8 * b];
  for (let n = 0; n <= 20000; n++) { const t = n * h; if (n % 400 === 0) maxe = Math.max(maxe, Math.abs(16 * x1 + 16 / z * x2 - yS(z, t)));
    const k1 = f(x1, x2), k2 = f(x1 + h / 2 * k1[0], x2 + h / 2 * k1[1]), k3 = f(x1 + h / 2 * k2[0], x2 + h / 2 * k2[1]), k4 = f(x1 + h * k3[0], x2 + h * k3[1]);
    x1 += h / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); x2 += h / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]); }
}
if (maxe > 1e-8) throw new Error("closed form vs RK4 " + maxe);
const ov = (z) => { let m = 0, tm = 0; for (let n = 0; n <= 50000; n++) { const t = n * 1e-4, v = yS(z, t); if (v > m) { m = v; tm = t; } } return [Math.max(0, m - 1), tm]; };
if (ov(4)[0] > 1e-12 || ov(10)[0] > 1e-12 || ov(5)[0] > 1e-12) throw new Error("z >= 4 must not overshoot");
if (!(ov(3.9)[0] > 0) && !(ov(3)[0] > 1e-3)) throw new Error("z < 4 overshoots"); if (!(ov(3)[0] > 1e-3)) throw new Error("z=3");
const o2 = ov(2); if (Math.abs(o2[0] - Math.exp(-2)) > 1e-6 || Math.abs(o2[1] - 0.5) > 1e-3) throw new Error("z=2 overshoot " + o2);
console.log(`maths ok: closed form = RK4 of the transfer function (max error ${maxe.toExponential(1)}), same poles (-4, -4) for every z; overshoot: z = 10, 5, 4: 0; z = 3: ${(100 * ov(3)[0]).toFixed(1)} %; z = 2: ${(100 * o2[0]).toFixed(2)} % (e^-2 = 13.53 %, at t = ${o2[1].toFixed(2)} s); z = 1: ${(100 * ov(1)[0]).toFixed(1)} %`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same poles. Why did it overshoot? (a zero)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
