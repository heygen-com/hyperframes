// BLOCK DIAGRAM REDUCTION (32 s voice-over, loop-safe, light Liquid Glass): six blocks, two feedback loops, four moves, one transfer function.
// Diagram: R -> (+) -> G1 -> (+) -> G2 -> [ G3 || G4 ] -> (+) -> C; H1 feeds G2's output back to the second junction (negative), H2 feeds C back to the first.
// Moves: 1 parallel (G3 + G4); 2 inner loop (G2 / (1 + G2 H1)); 3 series (G1 * inner * parallel); 4 outer loop (G / (1 + G H2)).
// T = C/R = G1 G2 (G3+G4) / (1 + G2 H1 + G1 G2 (G3+G4) H2).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
// ---- maths first: the four-move reduction against a direct solve of the signal equations (random gains), and the closed form
(function () {
  let seed = 11; const rr = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 1.8 + 0.3;
  const solve = (A, b) => { const n = b.length; for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]]; for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; } } const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; } return x; };
  for (let k = 0; k < 100; k++) {
    const [G1, G2, G3, G4, H1, H2] = Array.from({ length: 6 }, rr);
    // unknowns e1, e2, b, C with R = 1:  e1 + H2 C = 1;  e2 - G1 e1 + H1 b = 0;  b - G2 e2 = 0;  C - (G3 + G4) b = 0
    const [, , , C] = solve([[1, 0, 0, H2], [-G1, 1, H1, 0], [0, -G2, 1, 0], [0, 0, -(G3 + G4), 1]], [1, 0, 0, 0]);
    const N = G3 + G4, inner = G2 / (1 + G2 * H1), G = G1 * inner * N, T = G / (1 + G * H2);
    const closed = (G1 * G2 * N) / (1 + G2 * H1 + G1 * G2 * N * H2);
    for (const [v, w] of [[T, C], [closed, C]]) if (Math.abs(v - w) > 1e-9 * Math.max(1, Math.abs(w))) throw new Error("reduction " + v + " vs " + w);
  }
  console.log("maths ok: parallel, inner loop, series and outer loop (4 moves) and the closed form equal the direct solve of the signal equations (100 random gain sets)");
})();
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.2 - 1e-9);
const T = {
  all: sg("All of this...")[0], snap: sg("ONE block.")[0], hend: sg("ONE block.")[1],
  wat: sg("Watch.")[0], par: sg("Parallel blocks add:")[0], g34: sg("G3 plus G4.")[0], g34e: sg("G3 plus G4.")[1],
  fb: sg("A feedback loop becomes")[0], gh: sg("G over 1 plus GH.")[0], ghe: sg("G over 1 plus GH.")[1],
  ser: sg("Series blocks multiply.")[0], sere: sg("Series blocks multiply.")[1],
  outer: sg("Close the outer loop")[0], same: sg("the same way.")[0], samee: sg("the same way.")[1],
  six: sg("Six blocks.")[0], tf: sg("One transfer function.")[0],
};
const MD = 0.8;      // merge duration; the blocks meet (the snap) 0.7 s after the start, at the end of the phrase
T.u1 = T.g34e - 0.7; T.u2 = T.ghe - 0.7; T.u3 = T.sere - 0.7; T.u4 = T.samee - 0.7; T.MD = MD;
// hook: contraction 0.26 s ending on the snap (the word ONE), hold, rewind from HR0 to HR1
T.h0 = +(T.snap - 0.26).toFixed(3); T.HR0 = 2.4; T.HR1 = 2.8;
if (!(T.HR1 < T.wat + 0.3 && T.u1 + MD < T.fb && T.u2 + MD < T.ser && T.u3 + MD < T.outer && T.u4 + MD < T.six)) throw new Error("timing overlap");
const SEC = [[0, "ans"], [T.par - 0.05, "c1"], [T.fb - 0.05, "c2"], [T.ser - 0.05, "c3"], [T.outer - 0.05, "c4"], [T.six - 0.05, "ans"]];
// captions: one per spoken segment; the two hook pieces are one caption; the first is on from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { const A = +(a + LEAD - 0.1).toFixed(3), B = +(b + LEAD).toFixed(3); if (s === "is just") return; if (s === "ONE block.") { CAPS.push(["is just ONE block.", +(SEG.find((q) => q[0] === "is just")[1]).toFixed(3), B]); return; } CAPS.push([s, A, B]); });
CAPS[0][1] = 0;
const GEO = { d: { x: 40, y: 255, w: 1000, h: 780 }, p: { x: 40, y: 1045, w: 1000, h: 325 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Block diagram reduction", DUR, cfg: { T, SEC, GEO, CAP, CAPS }, panels, sched: { T, SEC, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T));
