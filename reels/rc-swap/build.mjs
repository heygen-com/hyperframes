// RC, SWAP THEM. One square wave (0 / 1 V, 500 Hz, half period 1 ms) into the same two parts, R = 10 kOhm and C = 33 nF (tau = RC = 0.33 ms).
// R in series, output across C: low-pass.  C in series, output across R: high-pass.  Output (steady state) vC for the first, vR = vin - vC for the second.
// No voice: SFX only. 12 s: 0-7 s the swap is swept live (output morphs low-pass -> high-pass), the answer lands at 8 s, 10-11.7 s sweep back.
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const src = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const sg = new Function("return " + src.split("//RC-BEGIN")[1].split("//RC-END")[0].trim())();      // the very function the page draws with: sg(kind, tMs), kind 0 vin, 1 vC (low-pass), 2 vR (high-pass)
const TAU = 0.33, H = 1;
// independent check: RK4 on tau dvC/dt = vin - vC with a real square wave, 40 periods, then the last two periods are compared with the closed form
const vin = (t) => (Math.floor(t / H) % 2 === 0 ? 1 : 0);
{
  let v = 0; const dt = 1e-4, f = (t, v) => (vin(t + 1e-9) - v) / TAU; let maxe = 0, maxe2 = 0, maxe3 = 0;
  for (let t = 0; t < 84; t += dt) {
    const k1 = f(t, v), k2 = f(t + dt / 2, v + dt / 2 * k1), k3 = f(t + dt / 2, v + dt / 2 * k2), k4 = f(t + dt, v + dt * k3); v += dt / 6 * (k1 + 2 * k2 + 2 * k3 + k4);
    const tt = t + dt; if (tt > 80 && tt < 84 && Math.abs(tt - Math.round(tt)) > 5e-4) { maxe = Math.max(maxe, Math.abs(v - sg(1, tt))); maxe2 = Math.max(maxe2, Math.abs((vin(tt) - v) - sg(2, tt))); maxe3 = Math.max(maxe3, Math.abs(sg(1, tt) + sg(2, tt) - sg(0, tt))); }
  }
  if (maxe > 2e-3 || maxe2 > 2e-3 || maxe3 > 1e-12) throw new Error(`RC curves ${maxe} ${maxe2} ${maxe3}`);
}
const a = Math.exp(-H / TAU);
if (Math.abs(sg(1, 1 - 1e-9) - 1 / (1 + a)) > 1e-6 || Math.abs(sg(1, 2 - 1e-9) - a / (1 + a)) > 1e-6) throw new Error("lp ripple levels");       // low-pass swings between a/(1+a) and 1/(1+a)
if (Math.abs(sg(2, 1e-9) - 1 / (1 + a)) > 1e-6 || Math.abs(sg(2, 1 + 1e-9) + 1 / (1 + a)) > 1e-6) throw new Error("hp spikes");                       // high-pass spikes: +-1/(1+a) at each edge
if (Math.abs(sg(2, 0.33 + 1e-9) / sg(2, 1e-9) - Math.exp(-1)) > 1e-6) throw new Error("spike decays with tau");
if (!(Math.abs(10e3 * 33e-9 - 0.33e-3) < 1e-12)) throw new Error("tau");
console.log(`maths ok: tau = RC = ${(1e4 * 33e-9 * 1e3).toFixed(2)} ms; closed form == RK4 (40 periods settled, max error < 2e-3); low-pass swings ${(a / (1 + a)).toFixed(3)}..${(1 / (1 + a)).toFixed(3)} V, high-pass spikes +-${(1 / (1 + a)).toFixed(3)} V decaying by 1/e in 0.33 ms; vC + vR = vin`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 380 }, B: { x: 32, y: 920, w: 1016, h: 520 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same two parts. Swap them. (RC)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
