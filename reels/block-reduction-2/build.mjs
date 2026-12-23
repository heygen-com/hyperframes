// BLOCK DIAGRAM REDUCTION 2 (v4 template): feedforward + pickoff-point move. 5 blocks, 1 loop, 6 steps, one transfer function.
// Diagram: R -> G1 -> (+)s2 -> [pickoff Pa] -> G2 -> (+)s3 -> [pickoff P] -> G3 -> C; Pa -> G4 (feedforward, skips G2) -> s3; H1 feeds P back to s2 (negative).
// Steps: 1 parallel G2 || G4 = G2+G4; 2 move the pickoff P past G3 (the tapped signal is C = G3 b, so the feedback block must become H1/G3); 3 relabel;
// 4 series N = (G2+G4) G3; 5 loop N / (1 + N (H1/G3)) = N / (1 + (G2+G4) H1); 6 series with G1: T = G1 (G2+G4) G3 / (1 + (G2+G4) H1).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
// ---- maths first: the six steps against a direct solve of the signal equations (random gains)
(function () {
  let seed = 11; const rr = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 1.8 + 0.3;
  const solve = (A, b) => { const n = b.length; for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]]; for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; } } const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; } return x; };
  for (let k = 0; k < 100; k++) {
    const [G1, G2, G3, G4, H1] = Array.from({ length: 5 }, rr);
    // unknowns u (output of s2), b (output of s3 = pickoff P), C with R = 1:  u + H1 b = G1 ;  b = G2 u + G4 u ;  C = G3 b
    const [, , C] = solve([[1, H1, 0], [-(G2 + G4), 1, 0], [0, -G3, 1]], [G1, 0, 0]);
    // step 1: parallel; step 2: the pickoff after G3 taps C = G3 b, so the feedback path needs H1/G3 to give the same signal H1 b
    const P1 = G2 + G4, Hm = H1 / G3; if (Math.abs(Hm * C - H1 * (C / G3)) > 1e-12) throw new Error("pickoff move");
    const N = P1 * G3, loop = N / (1 + N * Hm), simp = N / (1 + P1 * H1);          // step 3 series, step 4 loop (N Hm = (G2+G4) H1)
    if (Math.abs(loop - simp) > 1e-12 * Math.max(1, Math.abs(loop))) throw new Error("loop simplify");
    const T = G1 * simp, closed = (G1 * G3 * (G2 + G4)) / (1 + (G2 + G4) * H1);      // step 5 series with G1
    for (const [v, w] of [[T, C], [closed, C]]) if (Math.abs(v - w) > 1e-9 * Math.max(1, Math.abs(w))) throw new Error("reduction " + v + " vs " + w);
  }
  console.log("maths ok: parallel, pickoff move (H1 -> H1/G3), series, loop and series (6 steps) and the closed form equal the direct solve of the signal equations (100 random gain sets)");
})();
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.2 - 1e-9);
const T = {
  all: sg("All of this...")[0], snap: sg("ONE block.")[0], hend: sg("ONE block.")[1],
  wat: sg("Watch.")[0], par: sg("Parallel paths add:")[0], g24: sg("G2 plus G4.")[0], g24e: sg("G2 plus G4.")[1],
  pick: sg("Slide the pickoff point past G3,")[0], picke: sg("Slide the pickoff point past G3,")[1], hov: sg("and H1 becomes H1 over G3.")[0], hove: sg("and H1 becomes H1 over G3.")[1],
  ser1: sg("Series blocks multiply.")[0], ser1e: sg("Series blocks multiply.")[1],
  fb: sg("A feedback loop becomes")[0], gh: sg("G over 1 plus GH.")[0], ghe: sg("G over 1 plus GH.")[1],
  ser2: sg("Series again.")[0], ser2e: sg("Series again.")[1], tf: sg("One transfer function.")[0],
};
const MD = 0.8;      // morph duration; the parts meet (the snap) 0.7 s after the start
T.m1 = +(T.g24e - 0.7).toFixed(3); T.m2 = +(T.picke - 0.9).toFixed(3); T.m3 = +(T.hove - 0.7).toFixed(3); T.m4 = +(T.ser1e - 0.7).toFixed(3); T.m5 = +(T.ghe - 0.7).toFixed(3); T.m6 = +(T.ser2e - 0.5).toFixed(3); T.MD = MD;
T.h0 = +(T.snap - 0.26).toFixed(3); T.HR0 = 2.4; T.HR1 = 2.8;
const M = [T.m1, T.m2, T.m3, T.m4, T.m5, T.m6];
for (let k = 0; k < 5; k++) if (!(M[k] + MD < M[k + 1])) throw new Error("timing overlap " + k);
if (!(T.HR1 < T.wat + 0.3 && M[0] > T.par && M[5] + MD < T.tf + 0.4)) throw new Error("timing");
const SEC = [[0, "ans"], [T.par - 0.05, "c1"], [T.pick - 0.05, "c2"], [T.ser1 - 0.05, "c3"], [T.fb - 0.05, "c4"], [T.ser2 - 0.05, "c5"], [T.tf - 0.05, "ans"]];
// captions: one per spoken segment; the two hook pieces are one caption; the first is on from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { const A = +(a + LEAD - 0.1).toFixed(3), B = +(b + LEAD).toFixed(3); if (s === "is just") return; if (s === "ONE block.") { CAPS.push(["is just ONE block.", +(SEG.find((q) => q[0] === "is just")[1]).toFixed(3), B]); return; } CAPS.push([s, A, B]); });
CAPS[0][1] = 0;
const GEO = { d: { x: 40, y: 255, w: 1000, h: 780 }, p: { x: 40, y: 1045, w: 1000, h: 325 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Block diagram reduction", DUR, cfg: { T, SEC, GEO, CAP, CAPS, M }, panels, sched: { T, SEC, M, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T));
