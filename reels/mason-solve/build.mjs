// MASON'S RULE, SOLVED STEP BY STEP (22.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// One signal flow graph: R -> x1 -> x2 -> x3 -> C (gains G1..G4), a bypass R -> x3 (G5) and three feedback edges x2 -> x1 (H1), x3 -> x2 (H2), C -> x3 (H3).
// The film solves C/R with Mason's rule: forward paths P_k, individual loops L_i, loops that do not touch, Delta, Delta_k, and the assembled fraction.
// The build enumerates the forward paths, the loops and the non-touching sets from the edge list, builds every formula on screen from that data, and asserts the
// closed form against the node equations solved by Gaussian elimination (random gains). Every highlight window is checked against the caption on screen and
// against the node sets (which loops a path touches).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 22.0;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const smoothstep = (x) => {
  const u = Math.min(1, Math.max(0, x));
  return u * u * (3 - 2 * u);
};

// ------------------------------------------------------------------ the graph
const NODES = ["R", "x1", "x2", "x3", "C"];
const EDGES_G = [
  ["R", "x1", "G1"],
  ["x1", "x2", "G2"],
  ["x2", "x3", "G3"],
  ["x3", "C", "G4"],
  ["R", "x3", "G5"],
  ["x2", "x1", "H1"],
  ["x3", "x2", "H2"],
  ["C", "x3", "H3"],
];
// forward paths: simple paths R -> C; loops: simple cycles (each found once, from its lowest node)
const idx = (n) => NODES.indexOf(n);
const out = (n) => EDGES_G.filter((e) => e[0] === n);
const fwdPaths = [];
(function dfs(n, seen, edges) {
  if (n === "C") return void fwdPaths.push(edges);
  for (const e of out(n)) if (!seen.includes(e[1])) dfs(e[1], [...seen, e[1]], [...edges, e]);
})("R", ["R"], []);
const cycles = [];
for (const s of NODES) {
  (function dfs(n, seen, edges) {
    for (const e of out(n)) {
      if (e[1] === s) cycles.push([...edges, e]);
      else if (idx(e[1]) > idx(s) && !seen.includes(e[1]))
        dfs(e[1], [...seen, e[1]], [...edges, e]);
    }
  })(s, [s], []);
}
const nodesOf = (edges) => new Set(edges.flatMap((e) => [e[0], e[1]]));
const touch = (a, b) => [...nodesOf(a)].some((n) => nodesOf(b).has(n));
const gname = (edges) => edges.map((e) => e[2]);
// order them as the film names them: P1 is the longest path; L1, L2, L3 run from left to right
const P = [...fwdPaths].sort((a, b) => b.length - a.length);
const Lp = [...cycles].sort((a, b) => idx(a[0][0]) - idx(b[0][0]) || a.length - b.length);
// sets of loops that pairwise do not touch (size 2 and 3)
const nonTouch = (loops) => loops.every((a, i) => loops.every((b, j) => i === j || !touch(a, b)));
const subsets = (arr, k) =>
  k === 0 ? [[]] : arr.flatMap((x, i) => subsets(arr.slice(i + 1), k - 1).map((r) => [x, ...r]));
// Delta of a set of loops: 1 - sum L + sum of non-touching pairs - sum of non-touching triples ...
const deltaTerms = (loops) => {
  const t = [];
  for (let k = 1; k <= loops.length; k++)
    for (const sub of subsets(loops, k)) if (nonTouch(sub)) t.push({ k, loops: sub });
  return t;
};
const gainOf = (edges, g) => edges.reduce((p, e) => p * g[e[2]], 1);
const deltaVal = (loops, g) =>
  1 +
  deltaTerms(loops).reduce(
    (s, t) => s + (t.k % 2 ? -1 : 1) * t.loops.reduce((p, l) => p * gainOf(l, g), 1),
    0,
  );
const masonVal = (g) => {
  let num = 0;
  for (const p of P)
    num +=
      gainOf(p, g) *
      deltaVal(
        Lp.filter((l) => !touch(l, p)),
        g,
      );
  return num / deltaVal(Lp, g);
};
// the node equations by Gaussian elimination, R = 1; unknowns x1, x2, x3, C
const solveSFG = (g) => {
  const A = [
    [1, -g.H1, 0, 0, g.G1],
    [-g.G2, 1, -g.H2, 0, 0],
    [0, -g.G3, 1, -g.H3, g.G5],
    [0, 0, -g.G4, 1, 0],
  ];
  for (let i = 0; i < 4; i++) {
    let piv = i;
    for (let r = i + 1; r < 4; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
    [A[i], A[piv]] = [A[piv], A[i]];
    for (let r = 0; r < 4; r++)
      if (r !== i) {
        const f = A[r][i] / A[i][i];
        for (let c = 0; c < 5; c++) A[r][c] -= f * A[i][c];
      }
  }
  return A[3][4] / A[3][3];
};
// the closed form that the last caption shows (written out by hand, to be compared with everything above)
const closedForm = (g) =>
  (g.G1 * g.G2 * g.G3 * g.G4 + g.G5 * g.G4 * (1 - g.G2 * g.H1)) /
  (1 - g.G2 * g.H1 - g.G3 * g.H2 - g.G4 * g.H3 + g.G2 * g.H1 * g.G4 * g.H3);

// ------------------------------------------------------------------ the formulas, written from the data
const tn = (n) => n[0] + "_" + n.slice(1); // G1 -> G_1
const prodTex = (edges) => edges.map((e) => tn(e[2])).join("");
const loopName = (l) => "L_" + (Lp.indexOf(l) + 1);
const pathName = (p) => "P_" + (P.indexOf(p) + 1);
const deltaTex = (loops, named) => {
  const terms = deltaTerms(loops);
  let s = "1";
  for (const k of [1, 2, 3]) {
    const ts = terms.filter((t) => t.k === k);
    if (!ts.length) continue;
    const body = ts
      .map((t) => t.loops.map((l) => (named ? loopName(l) : prodTex(l))).join(""))
      .join("+");
    s += (k % 2 ? "-" : "+") + (k === 1 && ts.length > 1 ? "(" + body + ")" : body);
  }
  return s;
};
const freeLoops = (p) => Lp.filter((l) => !touch(l, p));
const numTex = P.map((p) => {
  const fl = freeLoops(p);
  return fl.length ? prodTex(p) + "(" + deltaTex(fl, false) + ")" : prodTex(p);
}).join("+");

(function assertGraph() {
  const fail = (m) => {
    throw new Error(m);
  };
  if (P.length !== 2) fail("expected two forward paths, found " + P.length);
  if (Lp.length !== 3) fail("expected three loops, found " + Lp.length);
  const eq = (a, b, what) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      fail(`${what}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  };
  eq(
    P.map(gname),
    [
      ["G1", "G2", "G3", "G4"],
      ["G5", "G4"],
    ],
    "forward paths",
  );
  eq(
    Lp.map(gname),
    [
      ["G2", "H1"],
      ["G3", "H2"],
      ["G4", "H3"],
    ],
    "loops",
  );
  const pairs = subsets(Lp, 2).filter(nonTouch);
  if (pairs.length !== 1 || Lp.indexOf(pairs[0][0]) !== 0 || Lp.indexOf(pairs[0][1]) !== 2)
    fail("the only non-touching pair must be L1, L3");
  if (subsets(Lp, 3).some(nonTouch)) fail("there must be no non-touching triple");
  eq(freeLoops(P[0]).map(loopName), [], "loops that miss P1");
  eq(freeLoops(P[1]).map(loopName), ["L_1"], "loops that miss P2");
  eq(deltaTex(Lp, true), "1-(L_1+L_2+L_3)+L_1L_3", "Delta in terms of the loops");
  eq(deltaTex(freeLoops(P[1]), true), "1-L_1", "Delta_2");
  eq(deltaTex(freeLoops(P[0]), true), "1", "Delta_1");
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  let n = 0;
  for (let q = 0; q < 2000; q++) {
    const g = {};
    for (const e of EDGES_G) g[e[2]] = (rnd() - 0.5) * 3;
    const den = closedForm(g);
    const ref = solveSFG(g);
    if (!Number.isFinite(ref) || Math.abs(deltaVal(Lp, g)) < 0.05) continue;
    n++;
    for (const [v, what] of [
      [masonVal(g), "Mason from the enumeration"],
      [den, "the closed form"],
    ])
      if (!(Math.abs(v - ref) <= 1e-9 * Math.max(1, Math.abs(ref))))
        fail(`${what} ${v} vs elimination ${ref}`);
  }
  if (n < 1500) fail("too few usable gain sets: " + n);
  console.log(
    `graph ok: ${P.length} forward paths, ${Lp.length} loops, 1 non-touching pair (L1, L3), no triple; Delta, Delta_1 = 1, Delta_2 = 1 - L1 from the node sets; Mason and the closed form equal the elimination in ${n} random gain sets`,
  );
})();

// ------------------------------------------------------------------ the camera: six poses, never still
const POSES = {
  wide: [540, 665, 1.0], // [centre x, centre y (canvas px), zoom]
  fwd: [540, 690, 1.12], // the main line from R to C
  byp: [440, 610, 1.3], // the bypass
  loopL: [442, 760, 1.5], // loop L1 (x1, x2)
  loopM: [640, 760, 1.5], // loop L2 (x2, x3)
  loopR: [832, 760, 1.5], // loop L3 (x3, C)
  gap: [637, 760, 1.3], // L1 and L3 with the gap between them
};
const HOLDS = [
  ["wide", 0, 1.3],
  ["fwd", 2.4, 4.0],
  ["byp", 5.0, 5.4],
  ["loopL", 6.2, 6.5],
  ["loopM", 7.2, 7.6],
  ["loopR", 8.3, 8.9],
  ["gap", 9.8, 11.2],
  ["fwd", 12.0, 13.4],
  ["byp", 14.2, 15.0],
  ["wide", 15.9, 16.6],
  ["fwd", 18.0, 18.6],
  ["wide", 19.8, 22.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "fwd", 1.3, 2.4, "ez"],
  ["fwd", "byp", 4.0, 5.0, "ezE"],
  ["byp", "loopL", 5.4, 6.2, "ez"],
  ["loopL", "loopM", 6.5, 7.2, "ezE"],
  ["loopM", "loopR", 7.6, 8.3, "ezE"],
  ["loopR", "gap", 8.9, 9.8, "ez"],
  ["gap", "fwd", 11.2, 12.0, "ezE"],
  ["fwd", "byp", 13.4, 14.2, "ezE"],
  ["byp", "wide", 15.0, 15.9, "ez"],
  ["wide", "fwd", 16.6, 18.0, "ez"],
  ["fwd", "wide", 18.6, 19.8, "ez"],
];
const baseCam = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  for (const [a, b, t0, t1, f] of MOVES)
    if (x >= t0 && x < t1) {
      const e = EASE[f]((x - t0) / (t1 - t0));
      return POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
    }
  for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
  throw new Error("no camera state at " + x);
};
const DRIFT = { ax: 26, fx: 3, px: 0.6, ay: 20, fy: 5, py: 1.9, az: 0.05, fz: 4, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages: caption ids by time, and the highlight windows
const SWAPS = [
  [2.6, 2],
  [5.8, 3],
  [9.0, 4],
  [12.2, 5],
  [15.2, 6],
  [19.4, 1],
]; // [time, caption id]; the last one returns to the first caption
const WIN = {
  P1: [
    [3.1, 4.5],
    [12.7, 13.8],
    [15.7, 19.0],
  ],
  P2: [
    [4.5, 5.8],
    [13.8, 15.1],
    [15.7, 19.0],
  ],
  L1: [
    [6.3, 7.25],
    [9.5, 11.9],
    [13.8, 15.1],
    [15.7, 19.0],
  ],
  L2: [
    [7.25, 8.2],
    [15.7, 19.0],
  ],
  L3: [
    [8.2, 9.0],
    [9.5, 11.9],
    [15.7, 19.0],
  ],
  PAIR: [[9.5, 11.9]],
};
const REV = { P: 5.8, L: 9.0, N: 10.2, hide: [19.4, 19.9] }; // when the readouts show what has been found, and when they go back to "?"
const win = (t, a, b, r = 0.2) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
const Wt = (name, t) =>
  Math.min(
    1,
    WIN[name].reduce((s, [a, b]) => s + win(t, a, b), 0),
  );
// which formula captions each highlight may appear under (the caption must tell the truth about the picture)
const ALLOWED = {
  P1: [2, 5, 6],
  P2: [2, 5, 6],
  L1: [3, 4, 5, 6],
  L2: [3, 6],
  L3: [3, 4, 6],
  PAIR: [4],
};

(function assertFilm() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // the camera closes and is never still
  const c0 = cam(0),
    c1 = cam(DUR);
  c0.forEach((v, i) => near(v, c1[i], 1e-9, "the camera closes (" + i + ")"));
  const eps = 1e-6;
  for (let i = 0; i < 3; i++)
    near(
      (cam(eps)[i] - cam(0)[i]) / eps,
      (cam(DUR)[i] - cam(DUR - eps)[i]) / eps,
      1e-3,
      "same slope",
    );
  for (const [p, t0, t1] of HOLDS) {
    if (t1 - t0 < 0.25 && !(t0 === 0 || t1 === DUR)) fail(`the hold at ${p} is too short`);
    for (let t = t0; t <= t1 - 1e-9; t += 0.05)
      baseCam(t).forEach((v, i) =>
        near(v, POSES[p][i], 1e-12, `the base camera is flat in the hold at ${p}`),
      );
  }
  let vmin = 1e9,
    vmax = 0;
  for (let i = 0; i < DUR * 60; i++) {
    const a = cam(i / 60),
      b = cam((i + 1) / 60);
    const v = Math.hypot(b[0] - a[0], b[1] - a[1], (b[2] / a[2] - 1) * 300);
    vmin = Math.min(vmin, v);
    vmax = Math.max(vmax, v);
  }
  if (!(vmin > 0.05)) fail("the camera is nearly still somewhere: " + vmin + " px per frame");
  if (!(vmax < 30)) fail("the camera moves too fast: " + vmax + " px per frame");
  // the caption schedule
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  const capAt = (t) => {
    let k = 1;
    for (const [ts, g] of SWAPS) if (t >= ts + 0.4) k = g;
    return k;
  };
  // highlights against captions, every 10 ms (outside the crossfades)
  for (let i = 0; i < DUR * 100; i++) {
    const t = i / 100;
    if (SWAPS.some(([ts]) => t >= ts - 0.02 && t < ts + 0.95)) continue;
    for (const g of Object.keys(WIN))
      if (Wt(g, t) > 0.02 && !ALLOWED[g].includes(capAt(t)))
        fail(`${g} is lit under caption ${capAt(t)} at t=${t}`);
  }
  // step 4 (the deltas): the loops lit with a path are exactly the loops that do not touch it
  const lit = (t) => ["L1", "L2", "L3"].filter((g) => Wt(g, t) > 0.5).join("");
  const wantFor = (p) =>
    freeLoops(p)
      .map((l) => "L" + (Lp.indexOf(l) + 1))
      .join("");
  for (const [a, b, p] of [
    [12.9, 13.7, P[0]],
    [14.0, 15.0, P[1]],
  ]) {
    for (let t = a; t <= b; t += 0.05) {
      const p1on = Wt("P1", t) > 0.5,
        p2on = Wt("P2", t) > 0.5;
      if (p === P[0] ? !(p1on && !p2on) : !(p2on && !p1on))
        fail("the wrong path is lit in step 4 at " + t);
      if (lit(t) !== wantFor(p))
        fail(
          `step 4 at ${t}: lit loops ${lit(t)} but the loops that miss the path are ${wantFor(p)}`,
        );
    }
  }
  // step 3: the pair that is lit together shares no node
  for (let t = 9.7; t <= 11.7; t += 0.05)
    if (lit(t) !== "L1L3") fail("step 3 must light exactly L1 and L3, got " + lit(t));
  // the highlight windows close well before the seam and open well after it
  for (const g of Object.keys(WIN))
    for (const [a, b] of WIN[g])
      if (a < 1 || b > DUR - 2.5) fail(`window ${g} ${a}-${b} is too close to the seam`);
  if (REV.hide[1] > DUR - 1.5) fail("the readouts must be back to ? well before the seam");
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; every highlight sits under a caption that is true of it; step 4 lights the loops that miss each path; step 3 lights exactly L1 and L3",
  );
})();

// ------------------------------------------------------------------ helpers
const tx = (s) => {
  try {
    return katex.renderToString(s, { throwOnError: true, output: "html", strict: "error" });
  } catch (err) {
    throw new Error("KaTeX failed on: " + s + " -> " + String(err.message).slice(0, 200));
  }
};
const it = (s) => `\\textit{${s}}`;
let L = {};
try {
  L = JSON.parse(fs.readFileSync(new URL("./layout.json", import.meta.url), "utf8"));
} catch {
  L = {};
}
function box({ id, cx, cy, w, h, size, color, html, cls = "", m = false, style = "" }) {
  return `<div ${id ? `id="${id}"` : ""} class="t ${cls}" ${m ? `data-m="${id}"` : ""} style="left:${cx - w / 2}px;top:${cy - h / 2}px;width:${w}px;height:${h}px;font-size:${size}px;color:${color};${style}">${html}</div>`;
}

// ------------------------------------------------------------------ geometry (canvas pixels)
const PA = [90, 330, 900, 760]; // the camera window (clipped)
const PB = [90, 1110, 900, 150]; // the three readouts
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{MASON'S RULE, SOLVED}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("A SIGNAL FLOW GRAPH, STEP BY STEP")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("FORWARD PATHS"), C.white),
  lab("lSg", 540, 1138, 290, 24, it("INDIVIDUAL LOOPS"), C.white),
  lab("lMg", 840, 1138, 290, 24, it("NON-TOUCHING PAIRS"), C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the six stages (the first is on screen in the first frame)
const CY_CNT = 1305,
  CY_FM = 1390;
const mkC = (id, tex, color, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_CNT,
    w: 860,
    h: 90,
    size,
    color,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const mkF = (id, tex, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_FM,
    w: 880,
    h: 100,
    size,
    color: C.blue,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const bn = (id, l1, l2, op) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2">${tx(l2)}</div></div>`;
const denTex = deltaTex(Lp, false);
const CAP = {
  1: {
    c: [it("FIND THE GAIN FROM R TO C"), C.red, 40],
    f: ["\\tfrac{C}{R}=\\dfrac{\\sum_k P_k\\Delta_k}{\\Delta}", 46],
    b: [it("TWO FORWARD PATHS, THREE LOOPS"), it("MASON'S RULE SOLVES IT IN FIVE STEPS")],
  },
  2: {
    c: [it("STEP 1: THE FORWARD PATHS"), C.blue, 40],
    f: [P.map((p) => pathName(p) + "=" + prodTex(p)).join(",\\ \\ "), 48],
    b: [it("A PATH FROM R TO C NEVER REPEATS A NODE"), it("THE BYPASS GIVES THE SECOND PATH")],
  },
  3: {
    c: [it("STEP 2: THE INDIVIDUAL LOOPS"), C.red, 40],
    f: [Lp.map((l) => loopName(l) + "=" + prodTex(l)).join(",\\ \\ "), 46],
    b: [it("A LOOP RETURNS TO ITS START NODE"), it("ITS GAIN IS THE PRODUCT ALONG IT")],
  },
  4: {
    c: [it("STEP 3: LOOPS THAT DO NOT TOUCH"), C.purple, 40],
    f: ["\\Delta=" + deltaTex(Lp, true), 46],
    b: [
      it("ONLY ") + "L_1" + it(" AND ") + "L_3" + it(" SHARE NO NODE"),
      it("SO THEIR PRODUCT JOINS ") + "\\Delta",
    ],
  },
  5: {
    c: [it("STEP 4: DELTA OF EACH PATH"), C.blue, 40],
    f: ["\\Delta_1=1,\\ \\ \\Delta_2=" + deltaTex(freeLoops(P[1]), true), 50],
    b: [
      pathName(P[0]) + it(" TOUCHES EVERY LOOP, SO ") + "\\Delta_1=1",
      pathName(P[1]) + it(" MISSES ") + "L_1" + it(", SO ") + "\\Delta_2=1-L_1",
    ],
  },
  6: {
    c: [it("STEP 5: ASSEMBLE THE ANSWER"), C.blue, 40],
    f: ["\\tfrac{C}{R}=\\dfrac{" + numTex + "}{" + denTex + "}", 40],
    b: [it("THE ANSWER COMES FROM THE GRAPH ALONE"), it("NO NODE EQUATION WAS SOLVED")],
  },
};
const GS = [1, 2, 3, 4, 5, 6];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}

// ------------------------------------------------------------------ the music-box notes: one at the start of every highlight window (kept clear of the caption bells)
const EDGES = [
  [3.1, "P1"],
  [4.5, "P2"],
  [6.3, "L1"],
  [7.25, "L2"],
  [8.2, "L3"],
  [9.5, "PAIR"],
  [12.7, "P1"],
  [13.8, "P2"],
  [15.7, "ALL"],
];
{
  const bells = CUES.map((c) => c[0]);
  for (const [te] of EDGES) {
    if (te < 0.25 || te > DUR - 0.25) throw new Error("a note on the seam: " + te);
    if (bells.some((b) => Math.abs(b - te) < 0.25))
      throw new Error("a note too close to a bell: " + te);
  }
}

// ------------------------------------------------------------------ guards
const allHtml = [header, labels, counters, formulas, banner].join("");
if (/class="[^"]*\b(mathbf|mathrm|mathbb|mathsf|mathtt|textrm|textsf|texttt)\b/.test(allHtml))
  throw new Error("upright / bold math style found");
const boldCount = (allHtml.match(/class="[^"]*\btextbf\b/g) || []).length;
if (boldCount !== 1)
  throw new Error("expected exactly one \\textbf (the header title), found " + boldCount);
if (Object.keys(L).length) {
  for (const [k, v] of Object.entries(L))
    if (v.w > 860) throw new Error(`${k} is ${v.w}px wide, limit 860`);
  console.log("layout ok: every measured formula fits");
}
console.log("typography ok: no \\mathbf / \\mathrm / upright math; one \\textbf (title only)");
console.log("final formula: " + CAP[6].f[0]);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, EDGES, WIN, swaps: SWAPS, cues: CUES }),
);

// ------------------------------------------------------------------ css
let kcss = fs.readFileSync(new URL("./vendor/katex/katex.min.css", import.meta.url), "utf8");
kcss = kcss.replace(
  /url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\),url\(fonts\/[^)]+?\.woff\) format\("woff"\),url\(fonts\/[^)]+?\.ttf\) format\("truetype"\)/g,
  'url(assets/fonts/$1.woff2) format("woff2")',
);
const css = `
${kcss}
.katex{font-size:1em !important;text-rendering:geometricPrecision}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#0A0A10;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;background:#0A0A10;overflow:hidden;
  background-image:linear-gradient(#161622 2px,transparent 2px),linear-gradient(90deg,#161622 2px,transparent 2px);background-size:60px 60px}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.panel{position:absolute;border-radius:28px;background:rgba(30,30,46,.55);border:1px solid rgba(255,255,255,.1)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{position:absolute;left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px;border-radius:24px;background:rgba(255,0,68,.08);border:2px solid rgba(255,0,68,.55)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = {
  DUR,
  WIN,
  REV,
  POSES,
  HOLDS,
  MOVES,
  DRIFT,
  SWAPS,
  CUES,
  PA,
  PB,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Mason Solve</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
<div class="panel" style="left:${PB[0]}px;top:${PB[1]}px;width:${PB[2]}px;height:${PB[3]}px"></div>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
${counters}
${formulas}
${banner}
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>
window.__CFG = ${JSON.stringify(CFG)};
${anim}
</script>
</body>
</html>
`;
}
fs.writeFileSync(
  new URL("./index.html", import.meta.url),
  page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"),
);
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./dist/index.html", import.meta.url), page("vendor/gsap/gsap.min.js"));
fs.cpSync(
  new URL("./vendor/gsap/", import.meta.url),
  new URL("./dist/vendor/gsap/", import.meta.url),
  { recursive: true },
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
