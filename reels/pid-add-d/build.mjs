// PID, ADD ONE LETTER: plant G(s) = 1/(s(s+1)), proportional gain Kp = 16, derivative on the measurement (u = Kp (r - y) - Kd dy/dt). Closed loop: y/r = Kp / (s^2 + (1 + Kd) s + Kp),
// wn = 4 rad/s, zeta = (1 + Kd) / 8. Knob = Kd: 0 -> 8 (zeta 0.125 -> 1.125). Unit step; overshoot exp(-pi zeta / sqrt(1 - zeta^2)): 67.3 % at Kd = 0, 0 for zeta >= 1 (Kd >= 7).
// Verified here: closed forms (under/critical/over-damped) vs an RK4 simulation of the ACTUAL loop (x1' = x2, x2' = -x2 + u, u = Kp (1 - x1) - Kd x2) for 9 values of Kd, max error < 2e-6;
// overshoot of the drawn curve = formula; at Kd = 7 no sample exceeds 1.
import { build, glass } from "../_liquid/page.mjs";
const KP = 16, WN = 4;
const yStep = (kd, t) => {
  const z = (1 + kd) / (2 * WN), a = z * WN;
  if (Math.abs(z - 1) < 1e-9) return 1 - Math.exp(-a * t) * (1 + a * t);
  if (z < 1) { const wd = WN * Math.sqrt(1 - z * z); return 1 - Math.exp(-a * t) * (Math.cos(wd * t) + (a / wd) * Math.sin(wd * t)); }
  const r = WN * Math.sqrt(z * z - 1), s1 = -a + r, s2 = -a - r; return 1 - (s2 * Math.exp(s1 * t) - s1 * Math.exp(s2 * t)) / (s2 - s1);
};
let maxe = 0;
for (const kd of [0, 1, 2, 3.5, 5, 6.5, 7, 7.5, 8]) {
  let x1 = 0, x2 = 0; const h = 1e-4;
  const f = (a, b) => [b, -b + KP * (1 - a) - kd * b];
  for (let n = 0; n <= 50000; n++) { const t = n * h; if (n % 500 === 0) maxe = Math.max(maxe, Math.abs(x1 - yStep(kd, t)));
    const k1 = f(x1, x2), k2 = f(x1 + h / 2 * k1[0], x2 + h / 2 * k1[1]), k3 = f(x1 + h / 2 * k2[0], x2 + h / 2 * k2[1]), k4 = f(x1 + h * k3[0], x2 + h * k3[1]);
    x1 += h / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); x2 += h / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]); }
}
if (maxe > 2e-6) throw new Error("closed form vs loop RK4: " + maxe);
const ov = (kd) => { let m = 0; for (let n = 0; n <= 5000; n++) m = Math.max(m, yStep(kd, 5 * n / 5000)); return m - 1; };
const Z0 = 1 / 8, OV0 = Math.exp(-Math.PI * Z0 / Math.sqrt(1 - Z0 * Z0));
if (Math.abs(ov(0) - OV0) > 2e-4) throw new Error("overshoot formula " + ov(0) + " vs " + OV0);
if (ov(7) > 1e-9 || ov(8) > 1e-9) throw new Error("kd>=7 must not overshoot");
if (!(ov(6) > 1e-4)) throw new Error("kd=6 should still overshoot slightly");
console.log(`maths ok: wn = sqrt(Kp) = 4, zeta = (1+Kd)/8; closed forms equal the RK4 of the actual loop (max error ${maxe.toExponential(1)}, Kd = 0..8, 5 s); overshoot at Kd = 0: ${(100 * ov(0)).toFixed(2)} % (formula ${(100 * OV0).toFixed(2)} %); Kd = 3.5 (zeta 0.5625): ${(100 * ov(3.5)).toFixed(1)} %; Kd = 6: ${(100 * ov(6)).toFixed(2)} %; Kd >= 7: 0`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Add one letter. Overshoot gone. (PID)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
