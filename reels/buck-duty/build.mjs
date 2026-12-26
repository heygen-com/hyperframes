// BUCK CONVERTER, ONE KNOB. Vin = 12 V, fs = 50 kHz (T = 20 us), L = 100 uH, C = 100 uF, load R = 10 ohm, ideal switch and diode. Continuous conduction: Vout = D * Vin.
// Verified here by a full switched-circuit simulation (RK4 on iL and vC, diode ideal, CCM) at D = 0.1 ... 0.9: the average output matches D * Vin, and iL stays > 0.
// No voice: SFX only. 12 s: 0.3-7 s D sweeps 10 % -> 90 % (the pulses widen, the output level rises), the rule lands at 8 s, 10-11.7 s back to 10 %.
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const VIN = 12, TS = 20e-6, L = 100e-6, C = 100e-6, RL = 10;
const sim = (D) => {                                   // steady state by simulation: returns { avg Vout, min iL, max iL, ripple of vC }
  let iL = 0, vC = 0; const dt = TS / 2000, N = Math.round(0.1 / dt);        // 100 ms: the slow L-C-R transient decays as exp(-t/2RC) = exp(-t/2 ms), so by 90 ms it is 1e-20
  const f = (on, iL, vC) => [((on ? VIN : 0) - vC) / L, (iL - vC / RL) / C];   // ideal diode catches the inductor current when the switch is off (CCM: iL > 0)
  let sumV = 0, n = 0, mn = 1e9, mx = -1e9, vmn = 1e9, vmx = -1e9;
  for (let k = 0; k < N; k++) {
    const t = k * dt, on = (k % 2000) < Math.round(D * 2000);   // integer phase (a float t % TS flips at the edges)
    const a = f(on, iL, vC), b = f(on, iL + dt / 2 * a[0], vC + dt / 2 * a[1]), c = f(on, iL + dt / 2 * b[0], vC + dt / 2 * b[1]), d = f(on, iL + dt * c[0], vC + dt * c[1]);
    iL += dt / 6 * (a[0] + 2 * b[0] + 2 * c[0] + d[0]); vC += dt / 6 * (a[1] + 2 * b[1] + 2 * c[1] + d[1]);
    if (k >= N - 4000) { sumV += vC; n++; mn = Math.min(mn, iL); mx = Math.max(mx, iL); vmn = Math.min(vmn, vC); vmx = Math.max(vmx, vC); }
  }
  return { avg: sumV / n, mn, mx, rip: vmx - vmn };
};
const rows = [];
for (const D of [0.1, 0.2, 0.3, 0.5, 0.7, 0.9]) { const r = sim(D); rows.push(`D=${D}: ${r.avg.toFixed(3)} V (ideal ${(D * VIN).toFixed(2)}), iL ${r.mn.toFixed(3)}..${r.mx.toFixed(3)} A, ripple ${(1e3 * r.rip).toFixed(1)} mV`); if (Math.abs(r.avg - D * VIN) > 0.03 * VIN * D + 0.02) throw new Error("avg " + rows.at(-1)); if (!(r.mn > 0)) throw new Error("not CCM at " + D); const rf = VIN * D * (1 - D) / (8 * L * C / (TS * TS)) ; if (Math.abs(r.rip - VIN * D * (1 - D) * TS * TS / (8 * L * C)) > 0.03 * VIN * D * (1 - D) * TS * TS / (8 * L * C) + 1e-4) throw new Error("ripple " + D + " " + r.rip); }
console.log("maths ok (switched-circuit RK4, steady state): " + rows.join(" | "));
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 380 }, B: { x: 32, y: 920, w: 1016, h: 520 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Turn one knob. Set the voltage. (buck)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
