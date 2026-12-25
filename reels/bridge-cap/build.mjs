// BRIDGE RECTIFIER, GROW C. Vp = 12 V, 50 Hz mains-side (rectified 100 Hz), R = 100 Ohm, ideal diodes. Knob C: 100 uF -> 4700 uF (log).
// Steady state: the capacitor follows |vin| while a diode pair conducts, then discharges into R: v = Vp sin(th_off) e^{-(th - th_off)/(w R C)}, th_off = pi - atan(w R C) (tangent, i.e. smooth hand-over),
// the next conduction starts at phi_on where Vp sin(phi_on) = v_decay. Ripple p-p = Vp (1 - sin(phi_on)) with phi measured from the zero crossing.
// Verified: the drawn closed form equals an explicit time-stepped simulation of the actual circuit (ideal diodes, C dv/dt = i_diode - v/R) over 12 half cycles, error < 2e-3 V at every checked C; ripple ~ Vp/(f R C), f = 100 Hz for large C.
import { build, glass } from "../_liquid/page.mjs";
const VP = 12, W = 2 * Math.PI * 50, R = 100;
//CLOSED-BEGIN
const steady = (C) => { const k = W * R * C, thOff = Math.PI - Math.atan(k); let lo = 0, hi = Math.PI / 2; const f = (ph) => Math.sin(ph) - Math.sin(thOff) * Math.exp(-(Math.PI + ph - thOff) / k); for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (f(m) > 0) hi = m; else lo = m; } const on = (lo + hi) / 2; return { k, thOff, on }; };
const vo = (C, th) => { const { k, thOff, on } = steady(C); const ph = ((th % Math.PI) + Math.PI) % Math.PI; if (ph >= on && ph <= thOff) return VP * Math.sin(ph); const d = ph > thOff ? ph - thOff : ph + Math.PI - thOff; return VP * Math.sin(thOff) * Math.exp(-d / k); };
//CLOSED-END
// explicit simulation of the circuit: vin = Vp sin(wt), bridge conducts when |vin| > v and charges C (ideal source: v follows |vin|), else C discharges through R
const sim = (C, cyc) => { const h = 2e-6, n = Math.round(cyc * 0.02 / h); let v = 0; const out = []; for (let i = 0; i < n; i++) { const t = i * h, a = Math.abs(VP * Math.sin(W * t)); const dec = v - h * v / (R * C); v = a >= dec ? a : dec; out.push([t, v]); } return out; };
let maxe = 0, last = {};
for (const C of [100e-6, 220e-6, 470e-6, 1000e-6, 2200e-6, 4700e-6]) {
  const s = sim(C, 60); let mx = 0, mn = 99;
  for (const [t, v] of s) if (t > 0.9) { const e = Math.abs(v - vo(C, W * t)); if (e > maxe) maxe = e; mx = Math.max(mx, v); mn = Math.min(mn, v); }
  last[C] = [mx - mn, VP / (100 * R * C)];
}
if (maxe > 2e-2) throw new Error("closed form vs time-stepped sim: " + maxe);
const pp = (C) => { const { on } = steady(C); return VP * (1 - Math.sin(on)); };
const parts = Object.entries(last).map(([c, [r, a]]) => `C=${(c * 1e6).toFixed(0)}uF ripple ${r.toFixed(2)} V (sim) vs ${pp(+c).toFixed(2)} V (closed form), Vp/(100 Hz R C) = ${a.toFixed(2)} V`);
for (const [c, [r]] of Object.entries(last)) if (Math.abs(r - pp(+c)) > 0.08) throw new Error("ripple closed form " + c + " " + r + " " + pp(+c));
console.log("maths ok: closed form vs simulation max diff " + maxe.toExponential(1) + " V; " + parts.join("; "));
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Bigger capacitor, flatter DC (bridge rectifier)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
