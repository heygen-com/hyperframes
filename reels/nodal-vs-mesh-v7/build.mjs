// NODAL vs MESH v7 (24 s, hook-first: opens on "Mesh needs three equations." voice-over; loop-safe, light Liquid Glass): one circuit solved both ways in two racing lanes; end card: count before you solve.
import { build, glass } from "../_liquid/page.mjs";
// ---- the maths, exactly (BigInt rationals)
const gcd = (a, b) => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
const Q = (n, d = 1n) => { n = BigInt(n); d = BigInt(d); const g = gcd(n, d) || 1n; const s = d < 0n ? -1n : 1n; return [s * n / g, s * d / g]; };
const add = (x, y) => Q(x[0] * y[1] + y[0] * x[1], x[1] * y[1]), mul = (x, y) => Q(x[0] * y[0], x[1] * y[1]), div = (x, y) => Q(x[0] * y[1], x[1] * y[0]), sub = (x, y) => add(x, mul(Q(-1), y));
const eq = (x, y) => x[0] === y[0] && x[1] === y[1];
const Vs = [Q(12), Q(0), Q(2), Q(0)], Rr = [Q(2), Q(6), Q(4), Q(6)];
// nodal: sum (V - Vs_k)/R_k = 0  ->  V * sum(1/R) = sum(Vs/R)
const sG = Rr.reduce((a, r) => add(a, div(Q(1), r)), Q(0)), sI = Rr.reduce((a, r, k) => add(a, div(Vs[k], r)), Q(0));
const V = div(sI, sG);
// x12: 6(V-12) + 2V + 3(V-2) + 2V = 13V - 78
const coefV = Q(6 + 2 + 3 + 2), konst = Q(-72 - 6);
if (!eq(coefV, Q(13)) || !eq(konst, Q(-78)) || !eq(V, Q(6)) || !eq(div(Q(78), Q(13)), Q(6))) throw new Error("nodal");
// mesh (clockwise, left to right): R matrix and source vector
const A = [[Q(8), Q(-6), Q(0)], [Q(-6), Q(10), Q(-4)], [Q(0), Q(-4), Q(10)]], b = [Q(12), Q(-2), Q(2)];
const det3 = (M) => add(add(mul(M[0][0], sub(mul(M[1][1], M[2][2]), mul(M[1][2], M[2][1]))), mul(Q(-1), mul(M[0][1], sub(mul(M[1][0], M[2][2]), mul(M[1][2], M[2][0]))))), mul(M[0][2], sub(mul(M[1][0], M[2][1]), mul(M[1][1], M[2][0]))));
const D = det3(A), I = [0, 1, 2].map((c) => div(det3(A.map((row, r) => row.map((v, k) => (k === c ? b[r] : v)))), D));
if (!eq(I[0], Q(3)) || !eq(I[1], Q(2)) || !eq(I[2], Q(1))) throw new Error("mesh");
// the mesh equations from the circuit: mesh1 = (2+6) i1 - 6 i2 = 12 ; mesh2 = -6 i1 + (6+4) i2 - 4 i3 = -2 ; mesh3 = -4 i2 + (4+6) i3 = 2
if (!eq(add(Rr[0], Rr[1]), Q(8)) || !eq(add(Rr[1], Rr[2]), Q(10)) || !eq(add(Rr[2], Rr[3]), Q(10))) throw new Error("mesh coefficients");
const Vmesh = mul(Rr[1], sub(I[0], I[1])), Vb4 = mul(Rr[3], I[2]);
const br = [I[0], sub(I[0], I[1]), sub(I[1], I[2]), I[2]];       // B1 up, B2..B4 down
const nodalBr = [div(sub(Vs[0], V), Rr[0]), div(sub(Q(0), sub(Q(0), V)), Rr[1]), div(sub(V, Vs[2]), Rr[2]), div(V, Rr[3])]; // B1 into the node, others out of it
if (!eq(Vmesh, Q(6)) || !eq(Vb4, Q(6)) || !eq(br[0], Q(3)) || !eq(br[1], Q(1)) || !eq(br[2], Q(1)) || !eq(br[3], Q(1))) throw new Error("branch currents");
if (!nodalBr.every((x, k) => eq(x, br[k]))) throw new Error("nodal vs mesh branch currents");
if (!eq(sub(br[0], add(add(br[1], br[2]), br[3])), Q(0))) throw new Error("KCL");
// the elimination steps shown in the mesh lane
const i2 = Q(2); const lin1 = Q(-9), lin2 = Q(39, 10), rhs = Q(-6, 5);
if (!eq(add(lin1, mul(lin2, i2)), rhs) || !eq(div(add(Q(2), mul(Q(4), i2)), Q(10)), Q(1)) || !eq(div(add(Q(12), mul(Q(6), i2)), Q(8)), Q(3))) throw new Error("elimination steps");
console.log("maths ok (exact): nodal 13V - 78 = 0 -> V = 6; mesh 3x3 (det " + D[0] + ") -> i = 3, 2, 1 A; V = 6(i1 - i2) = 6 = 6 i3; branch currents 3, 1, 1, 1 A agree with nodal; KCL ok; elimination steps check");
import fs from "node:fs";
// one continuous voice take (edit_take.py): where each script line starts and lasts, and its internal pauses
const TAKE = JSON.parse(fs.readFileSync(new URL("./voice/lines.json", import.meta.url)));
const LEAD = 0.1;                                          // v7: the voice starts almost at once
const LS = TAKE.lines.map((l) => +(LEAD + l.start).toFixed(3)), DURS = TAKE.lines.map((l) => l.dur);
const DUR = Math.ceil(LS[5] + DURS[5] + 0.8 - 1e-9);       // whole seconds: the pad tones and the loop seam need it
// every event below was placed by ear on the earlier one-clip-per-line voice; those clips' pauses (OLD) map piecewise-linearly onto the
// same pauses in the new take, so each event still lands on its word
const OLD = [
  { dur: 3.928 - 0.964, p: [[2.529 - 0.964, 2.783 - 0.964]] },   // v7: line 1 without "One circuit." (old clip from 0.964 s)
  { dur: 5.191, p: [[0.513, 0.942], [2.610, 2.827], [3.906, 4.052]] },
  { dur: 4.560, p: [[0.779, 0.984], [1.794, 1.959], [2.826, 3.188]] },
  { dur: 3.641, p: [[0.457, 0.952]] },
  { dur: 2.883, p: [[0.7535, 1.327]] },
  { dur: 3.449, p: [[1.430, 1.754], [2.118, 2.369]] },
];
const WARP = OLD.map((o, i) => {
  const nw = TAKE.lines[i];
  if (nw.pauses.length !== o.p.length) throw new Error("line " + (i + 1) + ": pause count changed " + o.p.length + " -> " + nw.pauses.length);
  return { x: [0, ...o.p.flat(), o.dur], y: [0, ...nw.pauses.flat(), nw.dur] };
});
const warp = (i, r) => { const { x, y } = WARP[i - 1]; if (r >= x[x.length - 1]) return y[y.length - 1] + (r - x[x.length - 1]); for (let k = 1; k < x.length; k++) if (r <= x[k]) return y[k - 1] + (y[k] - y[k - 1]) * (r - x[k - 1]) / (x[k] - x[k - 1]); };
const OFF1 = 0.964;                                        // v7: old line-1 clip time where the kept part begins
const L = (i, r) => +(LS[i - 1] + warp(i, i === 1 ? Math.max(0, r - OFF1) : r)).toFixed(3);   // time of a point r seconds into voice line i (old clip time)
// captions: short chunks, switching in the middle of the pause before the next phrase
const CAPS = [
  [1, "Mesh needs three equations.", 0, 2.66], [1, "Nodal needs one.", 2.66, 3.928],
  [2, "Mesh:", 0, 0.73], [2, "each loop takes", 0.73, 1.75], [2, "its own resistors,", 1.75, 2.72], [2, "minus the shared ones,", 2.72, 3.98], [2, "equals its source.", 3.98, 5.191],
  [3, "Three loops,", 0, 0.88], [3, "three equations,", 0.88, 1.88], [3, "solved together:", 1.88, 3.0], [3, "V is six volts.", 3.0, 4.56],
  [4, "Nodal:", 0, 0.7], [4, "every current leaving", 0.7, 2.15], [4, "the top node", 2.15, 2.78], [4, "adds to zero.", 2.78, 3.641],
  [5, "One equation.", 0, 1.04], [5, "V is six volts.", 1.04, 2.883],
  [6, "Count before you solve.", 0, 1.59], [6, "Here, one beats three.", 1.59, 3.449],
].map(([i, s, a, b], k) => [s, k === 0 ? 0 : L(i, a), L(i, b)]);   // v7: the first caption is on screen from frame 0
// mesh, all three rows built during line 2: lit = the part of the circuit lights up, tf = the term starts flying (lands tf + fly)
const SH2 = [L(2, 2.8), L(2, 2.95)], SH3 = [L(2, 3.3), L(2, 3.45)];   // the 6 ohm and the 4 ohm are shared: both rows' terms fly together
const M = [
  { start: L(2, 0.2), own: [L(2, 0.8), L(2, 1.1)], sh: [SH2], src: [L(2, 3.8), L(2, 4.1)], end: L(4, 0) },
  { start: L(2, 0.2), own: [L(2, 1.25), L(2, 1.55)], sh: [SH2, SH3], src: [L(2, 4.15), L(2, 4.45)], end: L(4, 0) },
  { start: L(2, 0.2), own: [L(2, 1.7), L(2, 2.0)], sh: [SH3], src: [L(2, 4.5), L(2, 4.8)], end: L(4, 0) },
];
const T = {
  L: LS, M, fly: 0.3,
  mAll: [L(1, 1.2), L(1, 1.6), L(1, 2.0)], hook: [0.05, L(1, 2.9)], qs: LS[1] - 0.7,
  w: [L(3, 0.0), L(3, 0.55), L(3, 1.1)], wend: L(3, 1.7), res: [L(3, 1.75), L(3, 2.15), L(3, 2.55)], vlit: L(3, 2.8), vtf: [L(3, 2.9), L(3, 3.9)], mland: L(3, 4.2),
  nundim: L(4, 0), node: L(4, 0.3), arrow: [L(4, 0.9), L(4, 1.2), L(4, 1.5), L(4, 1.8)], sumzero: L(4, 2.6),
  nfly: [L(4, 1.5), L(4, 1.9), L(4, 2.3), L(4, 2.7)], zero: L(4, 3.0), step: L(5, 0.4), nres: L(5, 1.8), nland: L(5, 2.1),
  same: L(6, 0.0), end: L(6, 0.35), card1: L(6, 0.7), card2: L(6, 1.2), verdict: L(6, 1.9), clear: DUR - 1.0, back: DUR - 0.5,
  dimMesh: [L(4, 0), L(6, 0)],
};
const SHIFT = 70;                                   // the whole reel sits 70 px lower (v5, v6)
const GEO0 = { circ: { x: 60, y: 250, w: 960, h: 350 }, nod: { x: 60, y: 610, w: 960, h: 310 }, mesh: { x: 60, y: 932, w: 960, h: 448 } };
const GEO = Object.fromEntries(Object.entries(GEO0).map(([k, z]) => [k, { ...z, y: z.y + SHIFT }]));
const CAP = { x: 90, y: 1490, w: 900, h: 104 };      // the caption pill under the lanes
const panels = glass("", GEO.circ.x, GEO.circ.y, GEO.circ.w, GEO.circ.h, 44) + glass("", GEO.nod.x, GEO.nod.y, GEO.nod.w, GEO.nod.h, 44) + glass("", GEO.mesh.x, GEO.mesh.y, GEO.mesh.w, GEO.mesh.h, 44);
build({ dir: import.meta.url, title: "Nodal vs mesh v7", DUR, cfg: { T, GEO: GEO0, SHIFT, CAP, CAPS }, panels, sched: { T, DURS, LS, TAKE: TAKE.take } });
