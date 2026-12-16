// NODAL vs MESH v2 (24 s loop, light Liquid Glass): one circuit solved both ways in two racing lanes; end card: count before you solve.
import { build, glass } from "../_liquid/page.mjs";
const DUR = 24.0;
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
const T = {
  arrow: [0.0, 0.75, 1.5, 2.25], nfly: [0.25, 1.0, 1.75, 2.5], zero: 3.5, step: 4.75, res: 5.75, nland: 6.25,
  mesh: [0.0, 3.75, 8.25], mend: [3.75, 8.25, 12.0],
  m1: [0.75, 1.75, 2.75], m2: [4.5, 5.5, 6.5, 7.5], m3: [9.0, 10.0, 11.0],
  w: [12.25, 13.5, 14.75, 16.0, 17.0], mres: 17.75, mland: 18.25, fly: 0.5,
  endfade: 19.25, end: 19.5, verdict: 21.5, clear: 23.0, back: 23.5,
};
const flat = (o) => Object.values(o).flatMap((v) => (Array.isArray(v) ? flat(v) : [v]));
for (const v of flat(T)) if (Math.abs(v * 4 - Math.round(v * 4)) > 1e-9) throw new Error("off the 0.25 s grid: " + v);
const GEO = { circ: { x: 60, y: 250, w: 960, h: 350 }, nod: { x: 60, y: 610, w: 960, h: 310 }, mesh: { x: 60, y: 932, w: 960, h: 448 }, banner: { x: 130, y: 1392, w: 820, h: 100 } };
if ((GEO.banner.y + GEO.banner.h) / 1920 >= 0.78) throw new Error("banner must end above 78 % of the height");
const panels = glass("", GEO.circ.x, GEO.circ.y, GEO.circ.w, GEO.circ.h, 44) + glass("", GEO.nod.x, GEO.nod.y, GEO.nod.w, GEO.nod.h, 44) + glass("", GEO.mesh.x, GEO.mesh.y, GEO.mesh.w, GEO.mesh.h, 44) +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
build({ dir: import.meta.url, title: "Nodal vs mesh v2", DUR, cfg: { T, GEO }, panels, sched: { T } });
