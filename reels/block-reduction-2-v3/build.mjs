// BLOCK DIAGRAM REDUCTION 2 v2 (v4 template): feedforward path + one feedback loop. 5 blocks, 4 moves, one transfer function.
// Diagram: R -> G1 -> (+)s2 -> [pickoff Pa] -> G2 -> (+)s3 -> [pickoff P] -> G3 -> C; Pa -> G4 (feedforward, skips G2) -> s3; H1 feeds P (before G3) back to s2 (negative).
// Moves: 1 parallel G2 || G4 = G2+G4; 2 loop around the pair (G2+G4) / (1 + (G2+G4) H1); 3 series with G3; 4 series with G1: T = G1 G3 (G2+G4) / (1 + (G2+G4) H1).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
// ---- maths first: the four moves against a direct solve of the signal equations (random gains)
(function () {
  let seed = 11; const rr = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 1.8 + 0.3;
  const solve = (A, b) => { const n = b.length; for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]]; for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; } } const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; } return x; };
  for (let k = 0; k < 100; k++) {
    const [G1, G2, G3, G4, H1] = Array.from({ length: 5 }, rr);
    // unknowns u (output of s2), b (output of s3 = pickoff P, before G3), C with R = 1:  u + H1 b = G1 ;  b = (G2 + G4) u ;  C = G3 b
    const [, , C] = solve([[1, H1, 0], [-(G2 + G4), 1, 0], [0, -G3, 1]], [G1, 0, 0]);
    const P = G2 + G4;                         // move 1: parallel
    const loop = P / (1 + P * H1);             // move 2: the pickoff sits before G3, so the loop closes around G2+G4 directly
    const s3 = loop * G3;                      // move 3: series with G3
    const T = G1 * s3;                         // move 4: series with G1
    const closed = (G1 * G3 * (G2 + G4)) / (1 + (G2 + G4) * H1);
    for (const [v, w] of [[T, C], [closed, C]]) if (Math.abs(v - w) > 1e-9 * Math.max(1, Math.abs(w))) throw new Error("reduction " + v + " vs " + w);
  }
  console.log("maths ok: parallel, loop around G2+G4, series with G3, series with G1 (4 moves) and the closed form equal the direct solve of the signal equations (100 random gain sets)");
})();
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.max(22, Math.ceil(VEND + 1.2 - 1e-9));
const T = {
  all: sg("All of this...")[0], snap: sg("ONE block.")[0], hend: sg("ONE block.")[1],
  wat: sg("Watch.")[0], par: sg("Parallel paths add:")[0], g24: sg("G2 plus G4.")[0], g24e: sg("G2 plus G4.")[1],
  loop: sg("The loop closes around that pair:")[0], gh: sg("G over 1 plus GH.")[0], ghe: sg("G over 1 plus GH.")[1],
  ser3: sg("Series with G3.")[0], ser3e: sg("Series with G3.")[1], ser1: sg("Series with G1.")[0], ser1e: sg("Series with G1.")[1],
  five: sg("Five blocks.")[0], four: sg("Four moves.")[0], tf: sg("One transfer function.")[0],
};
const MD = 0.8;      // morph duration; the parts meet (the snap) 0.7 s after the start
T.m1 = +(T.g24e - 0.7).toFixed(3); T.m2 = +(T.ghe - 0.7).toFixed(3); T.m3 = +(T.ser3e - 0.7).toFixed(3); T.m4 = +(T.ser1e - 0.7).toFixed(3); T.MD = MD;
T.h0 = 0.4; T.HR0 = 2.4; T.HR1 = 2.8;     // the contraction starts at 0.4 s and ends on the snap (the word ONE)
const M = [T.m1, T.m2, T.m3, T.m4];
for (let k = 0; k < 3; k++) if (!(M[k] + MD < M[k + 1])) throw new Error("timing overlap " + k);
if (!(T.HR1 < T.wat + 0.3 && M[0] > T.par && M[3] + MD < T.five)) throw new Error("timing");
const SEC = [[0, "ans"], [T.par - 0.05, "c1"], [T.loop - 0.05, "c2"], [T.ser3 - 0.05, "c3"], [T.ser1 - 0.05, "c4"], [T.five - 0.05, "fin"]];
// captions: one per spoken segment; the two hook pieces are one caption; the first is on from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { const A = +(a + LEAD - 0.1).toFixed(3), B = +(b + LEAD).toFixed(3); if (s === "is just") return; if (s === "ONE block.") { CAPS.push(["is just ONE block.", +(SEG.find((q) => q[0] === "is just")[1]).toFixed(3), B]); return; } CAPS.push([s, A, B]); });
CAPS[0][1] = 0;
const GEO = { d: { x: 40, y: 255, w: 1000, h: 780 }, p: { x: 40, y: 1045, w: 1000, h: 325 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Block diagram reduction 2 v2", DUR, cfg: { T, SEC, GEO, CAP, CAPS, M }, panels, sched: { T, SEC, M, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T));
