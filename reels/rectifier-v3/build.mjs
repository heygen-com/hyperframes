// 3-PHASE RECTIFIER v3 (37 s voice-over, loop-safe, light Liquid Glass): one fully controlled thyristor bridge, two loads.
// R-L: the inductor keeps the current smooth and continuous, so v_o is the delayed line voltage and V_dc = (3/pi) V_pk cos(alpha) for every
// alpha shown (0..75 deg); past 60 deg v_o dips below zero while i_o keeps flowing. R-C: the capacitor holds v_o near the peak; the bridge only
// tops it up in short current spikes. Both are simulated here (steady state, 0.05 deg steps) and asserted; the page draws the tables.
// Units: line-voltage peak V_pk = 1, R = 1. Firing: segment k (k = 1..6) starts when T_k fires at 30 + 60(k-1) + alpha deg and
// carries the line voltage cos(theta - 60k deg); conducting pairs T6T1, T1T2, T2T3, T3T4, T4T5, T5T6.
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const D2R = Math.PI / 180, QL = 4, QC = 15, RS = 0.02, AMAX = 75, NS = 360, STEP = 0.05;
const segOf = (th, al) => { const u = (((th - 30 - al) % 360) + 360) % 360; return 1 + Math.floor(u / 60); };   // 1..6
const line = (th, k) => Math.cos((th - 60 * k) * D2R);
function simRL(al) {           // continuous conduction: v_o = line voltage of the conducting pair; L di/dt = v_o - R i
  let i = (3 / Math.PI) * Math.cos(al * D2R); const v = [], c = []; let sv = 0, si = 0, n = 0;
  for (let cyc = 0; cyc < 24; cyc++) for (let s = 0; s < 360 / STEP; s++) {
    const th = s * STEP, vo = line(th, segOf(th, al));
    if (cyc === 23) { sv += vo; si += i; n++; if (s % Math.round(1 / STEP) === 0) { v.push(vo); c.push(i); } }
    i += (vo - i) / QL * STEP * D2R;
    if (cyc > 10 && i <= 0) throw new Error("RL current not continuous at alpha " + al);
  }
  return { v, i: c, vdc: sv / n, idc: si / n };
}
function simRC(al) {           // pulse-train gating: the pair of segment k may conduct during its 60 deg window when its line voltage exceeds v_C
  let vc = 0.9; const v = [], c = []; let sv = 0, si = 0, n = 0;
  for (let cyc = 0; cyc < 24; cyc++) for (let s = 0; s < 360 / STEP; s++) {
    const th = s * STEP, ln = line(th, segOf(th, al)), is = ln > vc ? (ln - vc) / RS : 0;
    if (cyc === 23) { sv += vc; si += is; n++; if (s % Math.round(1 / STEP) === 0) { v.push(vc); c.push(is); } }
    vc += (is - vc) / QC * STEP * D2R;
  }
  return { v, i: c, vdc: sv / n, idc: si / n };
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const RL = [], RC = [];
for (let a = 0; a <= AMAX; a++) { RL.push(simRL(a)); RC.push(simRC(a)); }
// ---- asserts: the closed forms and the claims the voice makes
for (let a = 0; a <= AMAX; a++) {
  const vdc = RL[a].vdc, th = (3 / Math.PI) * Math.cos(a * D2R);
  if (Math.abs(vdc - th) > 0.004) throw new Error(`RL V_dc at ${a}: ${vdc} vs ${th}`);
  if (Math.abs(RL[a].idc - vdc) > 0.004) throw new Error("RL: I_dc = V_dc / R (no average voltage across L) at " + a);
  if (Math.min(...RL[a].i) <= 0.05 * th) throw new Error("RL current must stay well above zero at " + a);
}
if (Math.min(...RL[60].v) < -1e-9 || Math.min(...RL[61].v) >= 0 || Math.min(...RL[75].v) > -0.2) throw new Error("RL: v_o dips below zero only past 60 deg");
const ripple = (x) => (Math.max(...x) - Math.min(...x)) / mean(x);
for (const a of [45, 60, 75]) {
  if (ripple(RL[a].i) > 0.45 * ripple(RL[a].v.map((x) => x + 1))) throw new Error("RL: current smoother than voltage at " + a);
  if (ripple(RC[a].v) > 0.12) throw new Error("RC: v_o flat at " + a + " (ripple " + ripple(RC[a].v) + ")");
  if (Math.max(...RC[a].i) < 3.5 * mean(RC[a].i)) throw new Error("RC: current in spikes at " + a);
}
for (const a of [0, 30]) if (RC[a].vdc < 0.9) throw new Error("RC: v_o close to the peak at " + a + ": " + mean(RC[a].v));
if (Math.abs(RC[45].idc - RC[45].vdc) > 0.01) throw new Error("RC: charge balance (I_dc = V_dc / R)");
const VDC = { RL: RL.map((s) => +s.vdc.toFixed(4)), RC: RC.map((s) => +s.vdc.toFixed(4)) };
console.log("sims ok: RL V_dc(0, 30, 60, 75) =", [0, 30, 60, 75].map((a) => VDC.RL[a].toFixed(3)).join(", "), "| RC V_dc =", [0, 30, 45, 60, 75].map((a) => VDC.RC[a].toFixed(3)).join(", "),
  "| RC spike peak/avg at 45 =", (Math.max(...RC[45].i) / mean(RC[45].i)).toFixed(1), "| RC ripple 45 =", ripple(RC[45].v).toFixed(3), "| RL i ripple 75 =", ripple(RL[75].i).toFixed(3));
const IMAX = { RL: Math.max(...RL.flatMap((s) => s.i)), RC: Math.max(...RC.flatMap((s) => s.i)) };
const q = (a) => a.map((x) => +x.toFixed(4));
const TAB = { RL: RL.map((s) => ({ v: q(s.v), i: q(s.i) })), RC: RC.map((s) => ({ v: q(s.v), i: q(s.i) })), VDC, IMAX, AMAX };
// ---- voice: phrases and caption chunks inside take.wav (voice/assemble.py, voice/split.py); the take starts at LEAD
const LEAD = 0.1;
const PH = JSON.parse(fs.readFileSync(new URL("./voice/phrases.json", import.meta.url))).phrases.map(([s, a, b]) => [s, +(a + LEAD).toFixed(3), +(b + LEAD).toFixed(3)]);
const CAPS = JSON.parse(fs.readFileSync(new URL("./voice/caps.json", import.meta.url))).map(([s, a, b], k) => [s, k === 0 ? 0 : +(a + LEAD).toFixed(3), +(b + LEAD).toFixed(3)]);
const at = (s) => { const p = PH.find((x) => x[0].startsWith(s)); if (!p) throw new Error("phrase " + s); return p[1]; };
const cap = (s) => { const p = CAPS.find((x) => x[0].startsWith(s)); if (!p) throw new Error("caption " + s); return p[1]; };
const VEND = PH[PH.length - 1][2];
const DUR = Math.ceil(VEND + 0.9);
// ---- the story (seconds): split view (both loads, alpha 60) -> single R-L -> R-C -> split again; t = 0 and t = DUR are the same frame
const T = {
  single: [at("Six thyristors") - 0.35, at("The inductor smooths") - 0.1],        // single-load view between these
  six: at("Six thyristors"), every: at("one every"), highest: cap("the highest"),
  ind: at("With an inductor"), smooth: at("the current stays"), avg: at("and the average"), cos: cap("falls with"),
  past: at("Past sixty"), neg: cap("below zero"), flow: at("yet the current"),
  swap: cap("for a capacitor"), flat: at("now the voltage"), peak: at("close to the peak"), spikes: cap("in sharp spikes"),
  tagL: at("The inductor smooths"), tagC: at("The capacitor smooths"),
};
// alpha (deg) of the single view: key points [t, alpha], eased between; the split view always shows alpha = 60 on both sides
const AK = [[T.single[0], 60], [T.single[0] + 0.7, 0], [T.cos, 0], [T.cos + 1.3, 60], [T.past + 0.1, 60], [T.past + 1.3, 75], [T.swap, 75], [T.swap + 0.9, 30], [T.single[1], 30]];
// cursor: one supply cycle per PC seconds (divides DUR so the loop closes)
const PC = DUR / (2 * Math.round(DUR / 3));                 // an even number of cycles: the 2-cycle plot window closes too
// gate pulses heard during the "six thyristors" line: every time the cursor passes a firing instant of the single view
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
const alphaAt = (t) => { if (t <= AK[0][0] || t >= AK[AK.length - 1][0]) return 60; for (let k = 1; k < AK.length; k++) if (t <= AK[k][0]) return AK[k - 1][1] + (AK[k][1] - AK[k - 1][1]) * ez((t - AK[k - 1][0]) / (AK[k][0] - AK[k - 1][0])); return 60; };
const PULSES = []; let prev = null;
for (let t = T.six; t < T.ind - 0.2; t += 0.001) { const th = (360 * t / PC) % 360, k = segOf(th, alphaAt(t)); if (prev !== null && k !== prev) PULSES.push([+t.toFixed(3), k]); prev = k; }
const SHIFT = 0;
const GEO = { circ: { x: 60, y: 385, w: 960, h: 330 }, v: { x: 60, y: 727, w: 960, h: 330 }, i: { x: 60, y: 1069, w: 960, h: 260 } };
const CAP = { x: 90, y: 1343, w: 900, h: 92 };
// no backdrop-filter: the renderer samples the blurred backdrop inconsistently (97 flicker frames in the first 4K render); a denser
// frosted fill over the soft orbs gives the same look, deterministically
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "3-phase rectifier v3", DUR, cfg: { T, AK, PC, GEO, CAP, CAPS, TAB, PULSES }, panels, sched: { T, AK, PC, PULSES, LEAD, PH, VDC } });
console.log("DUR", DUR, "PC", PC.toFixed(4), "pulses", PULSES.length, "voice end", VEND);
