// BLOCK DIAGRAM REDUCTION 3 (v4 template): two interlocking feedback loops + a parallel pair; the reduction needs a takeoff-point move.
// Diagram: R -> S1 -> G1 -> S2 -> G2 -> x; from x: G3 and G4 in parallel, summed (+,+) into C. H1: x -> S1 (negative). H2: C -> S2 (negative).
// Moves: 1 parallel Gp = G3+G4; 2 slide the takeoff x to AFTER Gp, so H1 becomes H1/Gp (the tapped signal is Gp times x); 3 inner loop G2 Gp / (1 + G2 Gp H2);
// 4 series with G1; 5 outer loop with H1/Gp: T = G1 G2 (G3+G4) / (1 + G1 G2 H1 + G2 (G3+G4) H2).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
// ---- maths first. Every intermediate diagram is solved from its own signal equations (complex Gaussian elimination) and compared with the claimed
// transfer function; Mason's gain formula gives the final result independently; the test point G1=2 G2=3 G3=4 G4=1 H1=0.5 H2=0.2 must give 30/7.
(function () {
  const cadd = (a, b) => [a[0] + b[0], a[1] + b[1]], csub = (a, b) => [a[0] - b[0], a[1] - b[1]], cmul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const cdiv = (a, b) => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; }, cabs = (a) => Math.hypot(a[0], a[1]);
  const C0 = [0, 0], C1 = [1, 0];
  // nodes are named; eqs[node] = list of [gain (complex), source node]; the node "R" is the input (value 1). returns the value of "C".
  const solve = (eqs) => {
    const names = Object.keys(eqs), n = names.length, ix = Object.fromEntries(names.map((s, i) => [s, i]));
    const A = names.map(() => Array(n).fill(C0)), rhs = names.map(() => C0);
    names.forEach((nm, i) => { A[i][i] = C1; for (const [g, src] of eqs[nm]) { if (src === "R") rhs[i] = cadd(rhs[i], g); else A[i][ix[src]] = csub(A[i][ix[src]], g); } });
    for (let i = 0; i < n; i++) {
      let p = i; for (let r = i + 1; r < n; r++) if (cabs(A[r][i]) > cabs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; [rhs[i], rhs[p]] = [rhs[p], rhs[i]];
      for (let r = i + 1; r < n; r++) { const f = cdiv(A[r][i], A[i][i]); for (let c = i; c < n; c++) A[r][c] = csub(A[r][c], cmul(f, A[i][c])); rhs[r] = csub(rhs[r], cmul(f, rhs[i])); }
    }
    const x = Array(n).fill(C0); for (let i = n - 1; i >= 0; i--) { let s = rhs[i]; for (let c = i + 1; c < n; c++) s = csub(s, cmul(A[i][c], x[c])); x[i] = cdiv(s, A[i][i]); }
    return x[ix.C];
  };
  const neg = (a) => [-a[0], -a[1]];
  const states = (G1, G2, G3, G4, H1, H2) => {
    const Gp = cadd(G3, G4), Hd = cdiv(H1, Gp), loop2 = cdiv(cmul(G2, Gp), cadd(C1, cmul(cmul(G2, Gp), H2))), Ga = cmul(G1, loop2);
    return [
      // S0: the diagram as given (takeoff x between G2 and the parallel pair)
      { e1: [[C1, "R"], [neg(H1), "x"]], a: [[G1, "e1"]], u: [[C1, "a"], [neg(H2), "C"]], x: [[G2, "u"]], p3: [[G3, "x"]], p4: [[G4, "x"]], C: [[C1, "p3"], [C1, "p4"]] },
      // S1 (move 1): the pair is one block Gp
      { e1: [[C1, "R"], [neg(H1), "x"]], a: [[G1, "e1"]], u: [[C1, "a"], [neg(H2), "C"]], x: [[G2, "u"]], C: [[Gp, "x"]] },
      // S2/S3 (move 2): the takeoff is after Gp; the feedback block is H1/Gp
      { e1: [[C1, "R"], [neg(Hd), "C"]], a: [[G1, "e1"]], u: [[C1, "a"], [neg(H2), "C"]], x: [[G2, "u"]], C: [[Gp, "x"]] },
      // S4 (move 3): the inner loop (S2, G2, Gp, H2) is one block
      { e1: [[C1, "R"], [neg(Hd), "C"]], a: [[G1, "e1"]], C: [[loop2, "a"]] },
      // S5 (move 4): series with G1
      { e1: [[C1, "R"], [neg(Hd), "C"]], C: [[Ga, "e1"]] },
    ];
  };
  const claimed = (G1, G2, G3, G4, H1, H2) => { const Gp = cadd(G3, G4); return cdiv(cmul(cmul(G1, G2), Gp), cadd(cadd(C1, cmul(cmul(G1, G2), H1)), cmul(cmul(G2, Gp), H2))); };
  // Mason: loops L1 = -G1 G2 H1, L2 = -G2 G3 H2, L3 = -G2 G4 H2 (all touch each other); paths G1 G2 G3 and G1 G2 G4 touch every loop
  const mason = (G1, G2, G3, G4, H1, H2) => { const L1 = neg(cmul(cmul(G1, G2), H1)), L2 = neg(cmul(cmul(G2, G3), H2)), L3 = neg(cmul(cmul(G2, G4), H2)); const D = csub(csub(csub(C1, L1), L2), L3); return cdiv(cadd(cmul(cmul(G1, G2), G3), cmul(cmul(G1, G2), G4)), D); };
  const check = (g, tag) => {
    const want = claimed(...g), m = mason(...g);
    if (cabs(csub(want, m)) > 1e-9 * Math.max(1, cabs(want))) throw new Error("mason " + tag);
    states(...g).forEach((st, k) => { const v = solve(st); if (cabs(csub(v, want)) > 1e-9 * Math.max(1, cabs(want))) throw new Error("state S" + k + " differs " + tag + " " + v + " vs " + want); });
  };
  const re = (x) => [x, 0];
  const g0 = [re(2), re(3), re(4), re(1), re(0.5), re(0.2)];
  const t0 = solve(states(...g0)[0]); if (Math.abs(t0[0] - 30 / 7) > 1e-12 || Math.abs(t0[1]) > 1e-12) throw new Error("test point " + t0); check(g0, "test point");
  let seed = 11; const rr = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 1.8 + 0.3;
  for (let k = 0; k < 200; k++) check(Array.from({ length: 6 }, () => [rr(), rr() - 1.1]), "complex " + k);
  console.log("maths ok: test point G1=2 G2=3 G3=4 G4=1 H1=0.5 H2=0.2 gives T = 30/7; all 6 intermediate diagrams (as given, parallel, takeoff moved, inner loop, series, outer loop) and Mason's formula equal the closed form at 200 random complex gain sets");
})();
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.max(22, Math.ceil(VEND + 1.0 - 1e-9));
const T = {
  all: sg("All of this...")[0], snap: sg("ONE block.")[0], hend: sg("ONE block.")[1],
  wat: sg("Watch.")[0], par: sg("Parallel paths add.")[0], pare: sg("Parallel paths add.")[1],
  pick: sg("Slide the takeoff point past that block,")[0], picke: sg("Slide the takeoff point past that block,")[1], hov: sg("and H1 gets divided by G3 plus G4.")[0], hove: sg("and H1 gets divided by G3 plus G4.")[1],
  inner: sg("The inner loop closes around G2 and that block.")[0], innere: sg("The inner loop closes around G2 and that block.")[1],
  ser: sg("Series with G1.")[0], sere: sg("Series with G1.")[1], outer: sg("The outer loop closes with H1 over G3 plus G4.")[0], outere: sg("The outer loop closes with H1 over G3 plus G4.")[1],
  six: sg("Six blocks.")[0], five: sg("Five moves.")[0], tf: sg("One transfer function.")[0],
};
const MD = 0.8;      // morph duration; the parts meet (the snap) 0.7 s after the start
T.m1 = +(T.pare - 0.7).toFixed(3); T.m2 = +(T.picke - 0.9).toFixed(3); T.m3 = +(T.hove - 1.0).toFixed(3); T.m4 = +(T.innere - 0.7).toFixed(3); T.m5 = +(T.sere - 0.7).toFixed(3); T.m6 = +(T.outere - 0.7).toFixed(3); T.MD = MD;
T.h0 = 0.4; T.HR0 = 2.4; T.HR1 = 2.8;     // the contraction starts at 0.4 s and ends on the snap (the word ONE)
const M = [T.m1, T.m2, T.m3, T.m4, T.m5, T.m6];
for (let k = 0; k < 5; k++) if (!(M[k] + MD < M[k + 1])) throw new Error("timing overlap " + k + " " + JSON.stringify(M));
if (!(T.HR1 < T.wat + 0.3 && M[0] > T.par && M[5] + MD < T.six)) throw new Error("timing");
const SEC = [[0, "ans"], [T.par - 0.05, "c1"], [T.pick - 0.05, "c2"], [T.inner - 0.05, "c3"], [T.ser - 0.05, "c4"], [T.outer - 0.05, "c5"], [T.six - 0.05, "fin"]];
// captions: one per spoken segment; the two hook pieces are one caption; the first is on from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { const A = +(a + LEAD - 0.1).toFixed(3), B = +(b + LEAD).toFixed(3); if (s === "is just") return; if (s === "ONE block.") { CAPS.push(["is just ONE block.", +(SEG.find((q) => q[0] === "is just")[1]).toFixed(3), B]); return; } CAPS.push([s, A, B]); });
// a pill holds one 44+ px line (<= 30 chars): longer lines are split at a word boundary near the middle, the time split in proportion to the characters
for (let q = 0; q < CAPS.length; q++) { const [s, a, c] = CAPS[q]; if (s.length <= 30) continue; const w = s.split(" "); let best = 1, bd = 1e9; for (let i = 1; i < w.length; i++) { const d = Math.abs(w.slice(0, i).join(" ").length - s.length / 2); if (d < bd) { bd = d; best = i; } } const L = w.slice(0, best).join(" "), R = w.slice(best).join(" "); const m = +(a + (c - a) * (L.length / s.length)).toFixed(3); CAPS.splice(q, 1, [L, a, m], [R, m, c]); q++; }
CAPS[0][1] = 0;
for (let q = 0; q < CAPS.length; q++) CAPS[q][2] = +Math.min(CAPS[q][2] + 0.2, q + 1 < CAPS.length ? CAPS[q + 1][1] : 1e9).toFixed(3);   // every pill holds 0.2 s past its line
const GEO = { d: { x: 40, y: 255, w: 1000, h: 780 }, p: { x: 40, y: 1045, w: 1000, h: 325 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Block diagram reduction 3", DUR, cfg: { T, SEC, GEO, CAP, CAPS, M }, panels, sched: { T, SEC, M, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T));
