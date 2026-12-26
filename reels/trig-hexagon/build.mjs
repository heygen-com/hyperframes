// THE TRIG HEXAGON: 27 identities from one drawing. Vertices clockwise from the top-left: sin, cos, cot, csc, sec, tan; a 1 in the middle.
//   reciprocal (opposite corners)        6 forms  V[i] = 1 / V[i+3]
//   quotient (next over the one after)  12 forms  V[i] = V[i+1] / V[i+2]  and  V[i] = V[i-1] / V[i-2]
//   product (the two neighbours)         6 forms  V[i] = V[i-1] * V[i+1]
//   triangles (top two squared add)      3 forms  sin^2 + cos^2 = 1, tan^2 + 1 = sec^2, 1 + cot^2 = csc^2
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const NM = ["sin", "cos", "cot", "csc", "sec", "tan"];
const F = [Math.sin, Math.cos, (x) => 1 / Math.tan(x), (x) => 1 / Math.sin(x), (x) => 1 / Math.cos(x), Math.tan];
const m6 = (i) => ((i % 6) + 6) % 6;
const IDS = [];                                   // {fam, text, ok(theta)}
for (let i = 0; i < 6; i++) IDS.push({ fam: "R", text: `${NM[i]} = 1/${NM[m6(i + 3)]}`, ok: (x) => F[i](x) * F[m6(i + 3)](x) - 1 });
for (let i = 0; i < 6; i++) IDS.push({ fam: "Q", text: `${NM[i]} = ${NM[m6(i + 1)]}/${NM[m6(i + 2)]}`, ok: (x) => F[i](x) * F[m6(i + 2)](x) - F[m6(i + 1)](x) }, { fam: "Q", text: `${NM[i]} = ${NM[m6(i - 1)]}/${NM[m6(i - 2)]}`, ok: (x) => F[i](x) * F[m6(i - 2)](x) - F[m6(i - 1)](x) });
for (let i = 0; i < 6; i++) IDS.push({ fam: "P", text: `${NM[i]} = ${NM[m6(i - 1)]}·${NM[m6(i + 1)]}`, ok: (x) => F[i](x) - F[m6(i - 1)](x) * F[m6(i + 1)](x) });
IDS.push({ fam: "T", text: "sin² + cos² = 1", ok: (x) => Math.sin(x) ** 2 + Math.cos(x) ** 2 - 1 }, { fam: "T", text: "tan² + 1 = sec²", ok: (x) => Math.tan(x) ** 2 + 1 - (1 / Math.cos(x)) ** 2 }, { fam: "T", text: "1 + cot² = csc²", ok: (x) => 1 + (1 / Math.tan(x)) ** 2 - (1 / Math.sin(x)) ** 2 });
if (IDS.length !== 27) throw new Error("count " + IDS.length);
for (const x of [0.2, 0.7, 1.1, 1.4, 2.0, 2.6, 3.5, 4.4, 5.3, 6.0]) for (const d of IDS) if (Math.abs(d.ok(x)) > 1e-9 * Math.max(1, Math.abs(Math.tan(x)) ** 2 + 1)) throw new Error("identity " + d.text + " at " + x + ": " + d.ok(x));
// rule geometry: the 'top two' corners of each shaded triangle (the two higher or level ones) are the squared terms; the lowest one is the right-hand side
console.log("maths ok: 27 identities (6 reciprocal + 12 quotient + 6 product + 3 Pythagorean) verified at 10 angles");
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.3 - 1e-9);
const T = {
  h1: sg("Twenty seven trig identities...")[0], h2: sg("one hexagon.")[0], u1: sg("Draw a hexagon, with a one in the middle.")[0], u2: sg("Opposite corners multiply to one.")[0],
  u3: sg("Each corner equals the next one, over the one after.")[0], u4: sg("Tangent is sine over cosine.")[0], u5: sg("Both directions, every corner.")[0],
  u6: sg("Each corner is the product of its neighbors.")[0], u7: sg("Sine is tangent times cosine.")[0], u8: sg("Every corner.")[0],
  u9: sg("Shade a triangle: the top two, squared, add up to the bottom one, squared.")[0], u10: sg("Twenty seven identities.")[0], u11: sg("One drawing.")[0],
};
T.SUCK = +(T.h2 - 0.05).toFixed(3); T.SNAP = +(T.h2 + 0.4).toFixed(3);
// schedule of the highlights; every identity lights up once, in this order, and the counter counts them
const EV = { recip: [], q: [], p: [], tri: [] }, CNT = [];
for (let k = 0; k < 3; k++) { const t = +(T.u2 + 0.45 + 0.75 * k).toFixed(3); EV.recip.push({ t, i: k }); CNT.push(t, +(t + 0.2).toFixed(3)); }
EV.q.push({ t: +(T.u4 + 0.5).toFixed(3), i: 5, d: 1, hold: 1.3 }, { t: +(T.u4 + 1.3).toFixed(3), i: 5, d: -1, hold: 1.0 }); CNT.push(EV.q[0].t, EV.q[1].t);
{ let t = T.u5 + 0.15; const dq = 0.2; for (let i = 0; i < 5; i++) for (const d of [1, -1]) { EV.q.push({ t: +t.toFixed(3), i, d, hold: dq + 0.04 }); CNT.push(+t.toFixed(3)); t += dq; } }
EV.p.push({ t: +(T.u7 + 0.35).toFixed(3), i: 0, hold: 1.5 }); CNT.push(EV.p[0].t);
{ let t = T.u8; const dp = 0.28; for (const i of [1, 2, 3, 4, 5]) { EV.p.push({ t: +t.toFixed(3), i, hold: dp + 0.05 }); CNT.push(+t.toFixed(3)); t += dp; } }
for (let k = 0; k < 3; k++) { const t = +(T.u9 + 0.2 + 1.7 * k).toFixed(3); EV.tri.push({ t, k }); CNT.push(t); }
CNT.sort((a, b) => a - b);
if (CNT.length !== 27) throw new Error("counter events " + CNT.length);
if (!(EV.q[EV.q.length - 1].t + 0.3 < T.u6 && EV.p[EV.p.length - 1].t + 0.3 < T.u9 + 0.2 && EV.tri[2].t + 1.2 < T.u10 && EV.recip[2].t + 0.9 < T.u3 + 0.3)) throw new Error("schedule overlaps the next part");
const CAPS = [];
const CAPTXT = { "Twenty seven trig identities...": "27 trig identities…", "Twenty seven identities.": "27 identities." };
SEG.forEach(([s, a, b]) => { CAPS.push([CAPTXT[s] || s, +(a + LEAD - 0.1).toFixed(3), +(b + LEAD).toFixed(3)]); }); CAPS[0][1] = 0;
{ const k = CAPS.findIndex((c) => c[0].startsWith("Shade a triangle")); const L = (x) => +(x + LEAD).toFixed(3);
  CAPS.splice(k, 1, ["Shade a triangle:", CAPS[k][1], L(24.516)], ["the top two, squared,", L(25.09 - 0.05), L(26.543)], ["add up to the bottom one, squared.", L(27.04 - 0.05), CAPS[k][2]]); }
const GEO = { H: { x: 40, y: 335, w: 1000, h: 725 }, P: { x: 40, y: 1075, w: 1000, h: 295 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "The trig hexagon: 27 identities", DUR, cfg: { T, GEO, CAP, CAPS, EV, CNT, IDS: IDS.map((d) => ({ fam: d.fam, text: d.text })) }, panels, sched: { T, LEAD, TAKE: "voice/take.wav", CNT, EV } });
console.log("DUR", DUR, JSON.stringify(T));
