// RLC, ONE RESISTOR. Series RLC, step input, output = capacitor voltage. L = 10 mH, C = 1 uF: wn = 1/sqrt(LC) = 1e4 rad/s, zeta = (R/2) sqrt(C/L) = R / 200,
// critical R = 2 sqrt(L/C) = 200 ohm. R = 20 ohm: zeta 0.1 (overshoot exp(-pi z / sqrt(1 - z^2)) = 72.9 %), 200 ohm: zeta 1, 1000 ohm: zeta 5.
// No voice-over: sound effects only. 12 s: 0-8 s a knob sweeps R from 20 ohm to 1 kOhm (the response goes from ringing to creeping), the answer (rule + the three curves) lands at 8 s (last third).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const src = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const vc = new Function("return " + src.split("//RLC-BEGIN")[1].split("//RLC-END")[0].trim())();      // the very function the page draws with
const L = 10e-3, Cc = 1e-6, wn = 1 / Math.sqrt(L * Cc);
// independent check: RK4 on  L C v'' + R C v' + v = 1,  v(0) = 0, v'(0) = 0  (units seconds)
const rk4 = (R, T, n = 200000) => { let v = 0, w = 0; const h = T / n, f = (v, w) => [w, (1 - v - R * Cc * w) / (L * Cc)]; for (let i = 0; i < n; i++) { const k1 = f(v, w), k2 = f(v + h / 2 * k1[0], w + h / 2 * k1[1]), k3 = f(v + h / 2 * k2[0], w + h / 2 * k2[1]), k4 = f(v + h * k3[0], w + h * k3[1]); v += h / 6 * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); w += h / 6 * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]); } return v; };
for (const R of [20, 57, 133, 199, 200, 201, 333, 700, 1000]) for (const t of [0.0002, 0.0007, 0.0015, 0.003, 0.005]) { const a = vc(R, t), b = rk4(R, t); if (Math.abs(a - b) > 1e-6) throw new Error(`curve R=${R} t=${t}: ${a} vs ${b}`); }
if (Math.abs(2 * Math.sqrt(L / Cc) - 200) > 1e-9) throw new Error("critical R");
const zeta = (R) => (R / 2) * Math.sqrt(Cc / L);
if (Math.abs(zeta(20) - 0.1) > 1e-12 || Math.abs(zeta(200) - 1) > 1e-12 || Math.abs(zeta(1000) - 5) > 1e-12) throw new Error("zeta");
const peak = (R) => { let m = 0; for (let t = 0; t <= 0.005; t += 1e-6) m = Math.max(m, vc(R, t)); return m; };
const os = peak(20) - 1, osF = Math.exp(-Math.PI * 0.1 / Math.sqrt(1 - 0.01));
if (Math.abs(os - osF) > 1e-4) throw new Error("overshoot " + os + " " + osF);
for (const R of [20, 60, 120, 190]) if (!(peak(R) > 1 + 1e-6)) throw new Error("should ring at " + R);                  // R < 200: overshoots
for (const R of [200, 201, 300, 600, 1000]) if (peak(R) > 1 + 1e-9) throw new Error("should not ring at " + R);             // R >= 200: monotone, never above 1
for (const R of [200, 1000]) { let p = 0; for (let t = 1e-6; t <= 0.005; t += 1e-6) { const v = vc(R, t); if (v < p - 1e-12) throw new Error("not monotone " + R); p = v; } }
console.log("maths ok: closed form == RK4 of LC v'' + RC v' + v = 1 at 9 values of R, 5 times; zeta 0.1 / 1 / 5; overshoot at 20 ohm " + (100 * os).toFixed(2) + " % (formula " + (100 * osF).toFixed(2) + " %); rings iff R < 200 ohm (checked 4 values below, 5 at or above)");
const DUR = 12;
const p200 = Math.log(10) / Math.log(50);
const T = { sweep: 8.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35, t200: +(8 * (1 - Math.pow(1 - p200, 1 / 1.8))).toFixed(3) };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 370 }, B: { x: 32, y: 910, w: 1016, h: 530 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "One resistor: ring or not? (series RLC)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
