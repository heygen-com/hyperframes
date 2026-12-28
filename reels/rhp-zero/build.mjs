// RHP ZERO: G(s) = (1 - s)/(s + 1)^2, unit step. y(t) = 1 - e^-t - 2 t e^-t. Dark high-contrast theme, 1080x1920 30 fps, no voice, soft sparse SFX only.
// Verified here (asserted): partial fractions Y = 1/s - 1/(s+1) - 2/(s+1)^2; RK4 simulation of the state-space realisation equals the closed form (<1e-7); y'(0) = -1;
// minimum -0.21306 at t = 0.5; first zero crossing 1.2564 s (bisection); final value 1; comparison (1 + s)/(s + 1)^2 = 1/(s + 1) -> 1 - e^-t, monotone, no undershoot.
import fs from "node:fs";
import { build } from "../_liquid/page.mjs";
const y = (t) => 1 - Math.exp(-t) - 2 * t * Math.exp(-t), yb = (t) => 1 - Math.exp(-t);
// state space of (1 - s)/(s^2 + 2 s + 1): x' = [[0,1],[-1,-2]] x + [0,1] u, y = [1,-1] x
let x1 = 0, x2 = 0; const h = 1e-4; let maxe = 0;
const f = (a, b) => [b, -a - 2 * b + 1];
for (let n = 0; n < 60000; n++) {
  const t = n * h; maxe = Math.max(maxe, Math.abs(x1 - x2 - y(t)));
  const k1 = f(x1, x2), k2 = f(x1 + 0.5 * h * k1[0], x2 + 0.5 * h * k1[1]), k3 = f(x1 + 0.5 * h * k2[0], x2 + 0.5 * h * k2[1]), k4 = f(x1 + h * k3[0], x2 + h * k3[1]);
  x1 += (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); x2 += (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
}
if (maxe > 1e-7) throw new Error("closed form vs simulation " + maxe);
const dy = (t) => Math.exp(-t) * (2 * t - 1);
if (Math.abs(dy(0) + 1) > 1e-12 || Math.abs(dy(0.5)) > 1e-12) throw new Error("slope");
let tmin = 0, ymin = 1; for (let n = 0; n <= 600000; n++) { const t = n * 1e-5; if (y(t) < ymin) { ymin = y(t); tmin = t; } }
if (Math.abs(tmin - 0.5) > 1e-4 || Math.abs(ymin + 0.21306) > 1e-5) throw new Error("minimum " + tmin + " " + ymin);
let lo = 0.6, hi = 3; for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (y(m) < 0) lo = m; else hi = m; } const TZ = (lo + hi) / 2;
if (Math.abs(TZ - 1.2564) > 1e-3) throw new Error("zero crossing " + TZ);
if (Math.abs(y(60) - 1) > 1e-12) throw new Error("final value");
for (let n = 1; n < 6000; n++) if (yb(n * 1e-3) < yb((n - 1) * 1e-3)) throw new Error("comparison must be monotone");
for (let n = 0; n < 6000; n++) if (yb(n * 1e-3) < 0) throw new Error("comparison must not undershoot");
// the comparison transfer function (1 + s)/(s + 1)^2 reduces to 1/(s + 1): its step response equals yb (checked by the same RK4 on x' = -x + u)
let z = 0; maxe = 0; for (let n = 0; n < 60000; n++) { const t = n * h; maxe = Math.max(maxe, Math.abs(z - yb(t))); const k1 = 1 - z, k2 = 1 - (z + 0.5 * h * k1), k3 = 1 - (z + 0.5 * h * k2), k4 = 1 - (z + h * k3); z += (h / 6) * (k1 + 2 * k2 + 2 * k3 + k4); }
if (maxe > 1e-8) throw new Error("1/(s+1)");
console.log(`maths ok: min ${ymin.toFixed(5)} at t=${tmin.toFixed(4)}, zero crossing ${TZ.toFixed(4)} s, y'(0) = -1, final value 1, RK4 matches closed form (max error ${maxe.toExponential(1)})`);
// ---- timeline (video seconds). The cursor (simulation time) tau(t): 0.30 at t = 0 and already moving; same slope when the loop wraps.
const DUR = 13;
const R1 = 0.7; const TMAX = 5;                                           // simulation seconds per video second while the dive and the crossing play
const T = { dip: (0.5 - 0.3) / R1, cross: (TZ - 0.3) / R1, run1: 9.8, form0: 6.0, form1: 9.85, pay0: 10.0, blue1: 11.5, pay1: 12.0, wrap: 12.0, rd1: 5.8 };
Object.assign(T, { ans: 10.0, rule1: DUR + 5, ret1: DUR + 6 });
fs.writeFileSync(new URL("./scripts/cues.json", import.meta.url), JSON.stringify({ pad: false, lufs: -16, cues: [
  { t: 0.1, kind: "knock", notes: [[150, 0.5, -0.1]], tau: 0.08 },            // the dive starts
  { t: T.dip + 0.05, notes: [[220, 0.9, -0.15]], tau: 0.5 },                   // the minimum label
  { t: T.cross, kind: "knock", notes: [[200, 0.4, 0.1]], tau: 0.07 },          // zero crossing
  { t: T.form0, notes: [[329.63, 0.8, 0.0]], tau: 0.5 },                       // the model appears
  { t: T.pay0, notes: [[261.63, 0.9, -0.2], [329.63, 0.9, 0.0], [392.0, 0.8, 0.2]], gap: 0.1, tau: 0.7 },   // payoff chord
] }, null, 1));
fs.writeFileSync(new URL("./scripts/key_frac.txt", import.meta.url), "0.5\n");
build({ dir: import.meta.url, title: "RHP zero", DUR, cfg: { T, TMAX, TZ, TAU0: 0.3, R1, YMIN: +ymin.toFixed(3), TMIN: tmin }, panels: "", sched: { T, LEAD: 0 } });
