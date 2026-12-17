// NODAL vs MESH v8 (27 s voice-over, loop-safe, light Liquid Glass): frame 0 = the answer card (mesh 3 equations, nodal 1, both V = 6 V); one circuit solved both ways; the card returns at the end. Everything inside the safe area y 250-1520.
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
// v8: the arrows show currents LEAVING the top node (down every branch): I1 = (V - 12) / 2 = -3 A, I2 = V / 6 = 1, I3 = (V - 2) / 4 = 1, I4 = V / 6 = 1
const ILEAVE = [div(sub(V, Q(12)), Q(2)), div(V, Q(6)), div(sub(V, Q(2)), Q(4)), div(V, Q(6))];
if (!eq(ILEAVE[0], Q(-3)) || !ILEAVE.slice(1).every((x) => eq(x, Q(1))) || !eq(ILEAVE.reduce(add, Q(0)), Q(0))) throw new Error("leaving currents");
// the elimination steps shown in the mesh lane
const i2 = Q(2); const lin1 = Q(-9), lin2 = Q(39, 10), rhs = Q(-6, 5);
if (!eq(add(lin1, mul(lin2, i2)), rhs) || !eq(div(add(Q(2), mul(Q(4), i2)), Q(10)), Q(1)) || !eq(div(add(Q(12), mul(Q(6), i2)), Q(8)), Q(3))) throw new Error("elimination steps");
console.log("maths ok (exact): nodal 13V - 78 = 0 -> V = 6; mesh 3x3 (det " + D[0] + ") -> i = 3, 2, 1 A; V = 6(i1 - i2) = 6 = 6 i3; branch currents 3, 1, 1, 1 A agree with nodal; KCL ok; elimination steps check");
import fs from "node:fs";
// ---- voice (voice8/assemble.py): energetic hook take + calm body take; every spoken segment in take.wav time
const SEG = JSON.parse(fs.readFileSync(new URL("./voice8/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s, n = 1) => { const hits = SEG.filter((x) => x[0] === s); if (hits.length < n) throw new Error("segment " + s); const [, a, b] = hits[n - 1]; return [+(a + LEAD).toFixed(3), +(b + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 0.9 - 1e-9);                  // whole seconds: the pad tones and the loop seam need it
// events were placed by ear on the v4 one-clip-per-line voice (old clip times r); each line maps piecewise-linearly through
// anchor pairs [old r, new absolute time] onto the words of the new take
const ANCH = [
  [[1.054, sg("Mesh needs three equations.")[0]], [2.529, sg("Mesh needs three equations.")[1]], [2.783, sg("Nodal needs one.")[0]], [3.928, sg("Nodal needs one.")[1]]],
  [[0, sg("Mesh:")[0]], [0.513, sg("Mesh:")[1]], [0.942, sg("each loop adds all its resistors,")[0]], [2.719, sg("minus each shared one")[0]], [3.979, sg("equals its source.")[0]], [5.191, sg("equals its source.")[1]]],
  [[0, sg("Three loops,")[0]], [0.779, sg("Three loops,")[1]], [0.984, sg("three")[0]], [1.794, sg("equations,")[1]], [1.959, sg("solved together:")[0]], [2.826, sg("solved together:")[1]], [3.188, sg("V is six volts.")[0]], [4.56, sg("V is six volts.")[1]]],
  [[0, sg("Nodal:")[0]], [0.457, sg("Nodal:")[1]], [0.952, sg("every current leaving")[0]], [3.641, sg("the top node adds to zero.")[1]]],
  [[0, sg("One equation.")[0]], [0.7535, sg("One equation.")[1]], [1.327, sg("V is six volts.", 2)[0]], [2.883, sg("V is six volts.", 2)[1]]],
  [[0, sg("Count before you solve.")[0]], [1.43, sg("Count before you solve.")[1]], [1.754, sg("Here,")[0]], [2.118, sg("Here,")[1]], [2.369, sg("one beats three.")[0]], [3.449, sg("one beats three.")[1]]],
];
const L = (i, r) => { const A = ANCH[i - 1]; if (r <= A[0][0]) return +(A[0][1] + (r - A[0][0])).toFixed(3); for (let k = 1; k < A.length; k++) if (r <= A[k][0]) return +(A[k - 1][1] + (A[k][1] - A[k - 1][1]) * (r - A[k - 1][0]) / (A[k][0] - A[k - 1][0])).toFixed(3); const Z = A[A.length - 1]; return +(Z[1] + r - Z[0]).toFixed(3); };
const LS = [1, 2, 3, 4, 5, 6].map((i) => L(i, i === 1 ? 1.054 : 0));
// captions: one chunk per spoken segment ("three" + "equations," joined); the first one is on screen from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { if (s === "equations,") { CAPS[CAPS.length - 1][0] = "three equations,"; CAPS[CAPS.length - 1][2] = +(b + LEAD).toFixed(3); return; } if (s === "Here,") { CAPS.push(["Here, one beats three.", +(a + LEAD).toFixed(3), 0]); return; } if (s === "one beats three.") { CAPS[CAPS.length - 1][2] = +(b + LEAD).toFixed(3); return; } CAPS.push([s, +(a + LEAD).toFixed(3), +(b + LEAD).toFixed(3)]); });
CAPS[0][1] = 0;
if (CAPS.some(([s]) => /own/.test(s))) throw new Error("line 2 must not say own");
// mesh, all three rows built during line 2: lit = the part of the circuit lights up, tf = the term starts flying (lands tf + fly)
const SH2 = [L(2, 2.8), L(2, 2.95)], SH3 = [L(2, 3.3), L(2, 3.45)];   // the 6 ohm and the 4 ohm are shared: both rows' terms fly together
const M = [
  { start: L(2, 0.2), own: [L(2, 0.8), L(2, 1.1)], sh: [SH2], src: [L(2, 3.8), L(2, 4.1)], end: L(4, 0) },
  { start: L(2, 0.2), own: [L(2, 1.25), L(2, 1.55)], sh: [SH2, SH3], src: [L(2, 4.15), L(2, 4.45)], end: L(4, 0) },
  { start: L(2, 0.2), own: [L(2, 1.7), L(2, 2.0)], sh: [SH3], src: [L(2, 4.5), L(2, 4.8)], end: L(4, 0) },
];
const T = {
  L: LS, M, fly: 0.3,
  // the answer card: on screen at t = 0 (and back from "count before you solve" to DUR); pulses on "three" and on "one"
  cardOut: LS[1] - 0.35, cardIn: L(6, 0), hookM: L(1, 1.6), hookN: L(1, 3.3),
  mAll: [L(1, 1.2), L(1, 1.6), L(1, 2.0)],
  res: [L(3, 1.95), L(3, 2.25), L(3, 2.55)], vlit: L(3, 2.8), vtf: [L(3, 2.9), L(3, 3.9)], mland: L(3, 4.2),
  nundim: L(4, 0), node: L(4, 0.3), arrow: [L(4, 0.9), L(4, 1.2), L(4, 1.5), L(4, 1.8)], sumzero: L(4, 2.6),
  nfly: [L(4, 1.5), L(4, 1.9), L(4, 2.3), L(4, 2.7)], zero: L(4, 3.0), step: L(5, 0.4), nres: L(5, 1.8), nland: L(5, 2.1),
  same: L(6, 0.0), verdict: L(6, 2.37), verdictOff: DUR - 0.9, clear: DUR - 1.0,
  dimMesh: [L(4, 0), L(6, 0)],
};
if (T.mland > 8.5 + 9) throw new Error("check timing");
// safe area y 250-1520: title 253-313, circuit 320-650, nodal 660-950, mesh 960-1390, caption pill 1398-1486, handle 1504
const SHIFT = 70;                                   // the circuit and lanes are drawn 70 px lower than their own coordinates
const GEO = { circ: { x: 60, y: 320, w: 960, h: 330 }, nod: { x: 60, y: 660, w: 960, h: 290 }, mesh: { x: 60, y: 960, w: 960, h: 430 } };
const GEO0 = Object.fromEntries(Object.entries(GEO).map(([k, z]) => [k, { ...z, y: z.y - SHIFT }]));
const CAP = { x: 90, y: 1398, w: 900, h: 88 };
// no backdrop-filter: the renderer samples the blurred backdrop inconsistently (dozens of flicker frames per 4K render); a denser
// frosted fill over the soft orbs gives the same look, deterministically
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + glass("", GEO.circ.x, GEO.circ.y, GEO.circ.w, GEO.circ.h, 44) + glass("", GEO.nod.x, GEO.nod.y, GEO.nod.w, GEO.nod.h, 44) + glass("", GEO.mesh.x, GEO.mesh.y, GEO.mesh.w, GEO.mesh.h, 44);
build({ dir: import.meta.url, title: "Nodal vs mesh v8", DUR, cfg: { T, GEO: GEO0, SHIFT, CAP, CAPS }, panels, sched: { T, LS, LEAD, TAKE: "voice8/take.wav" } });
console.log("DUR", DUR, "LS", LS.join(" "), "\nCAPS", JSON.stringify(CAPS));
