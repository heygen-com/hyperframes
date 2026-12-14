// BLOCK DIAGRAM vs MASON'S RULE: SAME SYSTEM, TWO ROUTES, ONE ANSWER (18.0 s, a seamless loop), Liquid Glass look.
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// The system: R -> sum1 (+R, -H2 C) -> G1 -> sum2 (+G1 out, -H1 C, +G3 R) -> G2 -> C, with G1 = 4, G2 = 2, G3 = 1, H1 = 0.5, H2 = 0.25.
// The film: the block diagram morphs into its signal flow graph, then a split race: route A (top lane) reduces the diagram (3 steps), route B (bottom lane) applies
// Mason's rule (4 steps), both land on C/R = 2.5, the lanes merge and the graph morphs back into the diagram (the loop closes on the first frame).
// The build asserts the numbers three independent ways (a linear solve of the node equations, Mason's rule computed by enumerating paths and loops of the graph,
// and the block diagram reduction), and the pop quiz (H1 removed: 10/3).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", ink: "#14213D" };
const BT = "#0072DC"; // the blue of reading text on the pale glass (contrast 3:1 and more); the brand blue stays on strokes and graphics
const W = 1080,
  H = 1920,
  DUR = 18.0;
const TAU2 = 2 * Math.PI;

// ------------------------------------------------------------------ the system
const SYS = { G1: 4, G2: 2, G3: 1, H1: 0.5, H2: 0.25 };

// ------------------------------------------------------------------ the schedule (seconds)
const T = {
  morph: [0.0, 1.5], // the block diagram becomes the signal flow graph (moving from the first frame)
  split: [1.75, 2.75], // one panel becomes two lanes
  merge: [15.25, 16.25], // the lanes become one panel again
  laneIn: 2.5, // the lane headers and strips arrive
  laneOut: 15.0,
  stepsA: [3.5, 6.0, 8.5], // block diagram reduction: three steps
  landA: 10.5,
  stepsB: [3.5, 6.0, 8.5, 11.0], // Mason: four steps
  landB: 13.0,
  tagSwap: [0.5, 16.0], // the "block diagram" tag becomes "signal flow graph" and back
  chipsOut: 1.75,
  chipsIn: 16.0,
}; // every sound event sits on the 0.25 s grid of the 120 bpm groove
const SWAPS = [
  [0.25, 2],
  [2.5, 3],
  [13.25, 4],
  [17.0, 1],
]; // [time, caption id]
const STAGECOL = { 1: C.red, 2: BT, 3: C.purple, 4: C.red };
const STAGEGLOW = { 1: "b", 2: "p", 3: "r", 4: "b" };

// ------------------------------------------------------------------ the maths, three independent ways
(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the node equations, solved by Gaussian elimination: unknowns x1 (sum1), x2 (sum2), c; R = 1
  const solve = (G1, G2, G3, H1, H2) => {
    // x1 + H2 c = 1 ; -G1 x1 + x2 + H1 c = G3 ; -G2 x2 + c = 0
    const A = [
      [1, 0, H2, 1],
      [-G1, 1, H1, G3],
      [0, -G2, 1, 0],
    ];
    for (let i = 0; i < 3; i++) {
      let p = i;
      for (let r = i + 1; r < 3; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
      [A[i], A[p]] = [A[p], A[i]];
      for (let r = 0; r < 3; r++)
        if (r !== i) {
          const f = A[r][i] / A[i][i];
          for (let c = i; c < 4; c++) A[r][c] -= f * A[i][c];
        }
    }
    return A[2][3] / A[2][2];
  };
  // 2. Mason's rule by enumeration on the graph: nodes R, x1, x2, C; edges with gains
  const mason = (G1, G2, G3, H1, H2) => {
    const E = [
      ["R", "x1", 1],
      ["x1", "x2", G1],
      ["x2", "C", G2],
      ["R", "x2", G3],
      ["C", "x2", -H1],
      ["C", "x1", -H2],
    ];
    const out = (n) => E.filter((e) => e[0] === n);
    const paths = [];
    const dfs = (n, seen, gain, nodes) => {
      if (n === "C") {
        paths.push({ gain, nodes: new Set(nodes) });
        return;
      }
      for (const [, to, g] of out(n)) if (!seen.has(to)) dfs(to, new Set([...seen, to]), gain * g, [...nodes, to]);
    };
    dfs("R", new Set(["R"]), 1, ["R"]);
    const loops = [];
    for (const start of ["x1", "x2", "C"]) {
      const walk = (n, seen, gain, nodes) => {
        for (const [, to, g] of out(n)) {
          if (to === start) {
            const key = [...nodes].sort().join(",");
            if (!loops.some((l) => l.key === key && Math.abs(l.gain - gain * g) < 1e-12)) loops.push({ key, gain: gain * g, nodes: new Set(nodes) });
          } else if (!seen.has(to) && to > start) walk(to, new Set([...seen, to]), gain * g, [...nodes, to]);
        }
      };
      walk(start, new Set([start]), 1, [start]);
    }
    const touch = (a, b) => [...a.nodes].some((n) => b.nodes.has(n));
    // Delta = 1 - sum L + sum of products of pairs of non-touching loops - ...
    const delta = (excl) => {
      const ls = loops.filter((l) => !excl || ![...l.nodes].some((n) => excl.nodes.has(n)));
      let d = 1;
      // the sum over all sets of mutually non-touching loops, with sign (-1)^k
      const rec = (i, chosen, prod) => {
        for (let j = i; j < ls.length; j++) {
          if (chosen.some((c) => touch(c, ls[j]))) continue;
          const ch = [...chosen, ls[j]];
          const pr = prod * ls[j].gain;
          d += Math.pow(-1, ch.length) * pr;
          rec(j + 1, ch, pr);
        }
      };
      rec(0, [], 1);
      return d;
    };
    const D = delta(null);
    let T = 0;
    for (const p of paths) T += (p.gain * delta(p)) / D;
    return { T, D, paths, loops };
  };
  const R0 = mason(SYS.G1, SYS.G2, SYS.G3, SYS.H1, SYS.H2);
  near(solve(SYS.G1, SYS.G2, SYS.G3, SYS.H1, SYS.H2), 2.5, 1e-12, "the linear solve gives 2.5");
  near(R0.T, 2.5, 1e-12, "Mason (enumerated) gives 2.5");
  near(R0.D, 4, 1e-12, "Delta = 4");
  if (R0.paths.length !== 2) fail("the graph has two forward paths");
  const pg = R0.paths.map((p) => p.gain).sort((a, b) => a - b);
  near(pg[0], 2, 1e-12, "P2 = G3 G2 = 2");
  near(pg[1], 8, 1e-12, "P1 = G1 G2 = 8");
  const lg = R0.loops.map((l) => l.gain).sort((a, b) => a - b);
  if (R0.loops.length !== 2) fail("the graph has two loops, found " + R0.loops.length);
  near(lg[0], -2, 1e-12, "L2 = -G1 G2 H2 = -2");
  near(lg[1], -1, 1e-12, "L1 = -G2 H1 = -1");
  if (!R0.loops.every((a) => R0.loops.every((b) => [...a.nodes].some((n) => b.nodes.has(n))))) fail("the two loops must touch");
  // delta_k = 1 for both paths (both paths touch both loops)
  // 3. the block diagram reduction
  const inner = SYS.G2 / (1 + SYS.G2 * SYS.H1);
  near(inner, 1, 1e-12, "the inner loop G2 / (1 + G2 H1) = 1");
  // C = inner (G1 (R - H2 C) + G3 R) = 4 R - C + R
  near(inner * SYS.G1 * SYS.H2, 1, 1e-12, "inner G1 H2 = 1, so C = 4R - C + R");
  near((inner * SYS.G1 + inner * SYS.G3) / (1 + inner * SYS.G1 * SYS.H2), 2.5, 1e-12, "the reduction gives 2.5");
  // 4. random systems: the three routes agree
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let q = 0; q < 300; q++) {
    const g = [0.2 + 5 * rnd(), 0.2 + 5 * rnd(), 5 * rnd(), 2 * rnd(), 2 * rnd()];
    const a = solve(...g),
      b = mason(...g).T;
    const inn = g[1] / (1 + g[1] * g[3]);
    const c = (inn * g[0] + inn * g[2]) / (1 + inn * g[0] * g[4]);
    near(a, b, 1e-9, "linear solve vs Mason, case " + q);
    near(a, c, 1e-9, "linear solve vs reduction, case " + q);
  }
  // 5. the pop quiz: H1 removed
  near(solve(SYS.G1, SYS.G2, SYS.G3, 0, SYS.H2), 10 / 3, 1e-12, "pop quiz: H1 = 0 gives 10/3");
  near(mason(SYS.G1, SYS.G2, SYS.G3, 0, SYS.H2).T, 10 / 3, 1e-12, "pop quiz by Mason");
  // 6. the schedule
  for (let s = 1; s < SWAPS.length; s++) if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to caption 1");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8) fail("the last swap leaves no time to settle before the seam");
  for (const arr of [T.stepsA, T.stepsB]) for (let i = 1; i < arr.length; i++) if (arr[i] - arr[i - 1] < 1.0) fail("steps closer than 1 s");
  if (!(T.landA < T.landB)) fail("the lanes land in the order A, B");
  if (!(T.landA > T.stepsA[2] && T.landB > T.stepsB[3])) fail("a lane lands after its last step");
  console.log(
    "maths ok: C/R = 2.5 by the node equations (Gaussian elimination), by Mason's rule enumerated on the graph (P1 = 8, P2 = 2, L1 = -1, L2 = -2, touching, Delta = 4, Delta_1 = Delta_2 = 1) and by the reduction (inner loop = 1, C = 5R - C); 300 random systems agree on all three routes; pop quiz H1 = 0 gives 10/3 (both routes); " +
      `steps: block diagram ${T.stepsA.length}, Mason ${T.stepsB.length}; swaps at ${SWAPS.map((x) => x[0].toFixed(1)).join(", ")} s`,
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
const glass = (id, x, y, w, h, r, cls = "", extra = "") =>
  `<div ${id ? `id="${id}"` : ""} class="glass ${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${r}px;${extra}"><i class="tint"></i><i class="sp"></i><i class="sh"></i></div>`;

// ------------------------------------------------------------------ geometry (canvas pixels)
const HERO = { x: 60, y: 312, w: 960, h: 928 };
const LANE_H = 456;
const LANE_A = { x: 60, y: 312, w: 960, h: LANE_H };
const LANE_B = { x: 60, y: 784, w: 960, h: LANE_H };
const WORLD = { w: 900, top: -192, bot: 232 }; // the diagram's own coordinates: x 0..900, y -184..220 (the main row is y = 0)
const VIEW = {
  hero: { ox: 90, oy: 586, s: 1.0 },
  A: { ox: 60 + (960 - 900 * 0.74) / 2, oy: LANE_A.y + 70 + 192 * 0.74, s: 0.74 },
  B: { ox: 60 + (960 - 900 * 0.74) / 2, oy: LANE_B.y + 70 + 192 * 0.74, s: 0.74 },
};
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ the header: the hook, on screen from the first frame
const header = `
<div id="orbs" data-layout-ignore>
<div class="orb" id="o1" style="left:-220px;top:80px;width:760px;height:760px;background:radial-gradient(closest-side,rgba(255,150,196,.95),rgba(255,150,196,0))"></div>
<div class="orb" id="o2" style="left:600px;top:560px;width:820px;height:820px;background:radial-gradient(closest-side,rgba(120,190,255,.95),rgba(120,190,255,0))"></div>
<div class="orb" id="o3" style="left:-260px;top:1260px;width:820px;height:820px;background:radial-gradient(closest-side,rgba(190,165,255,.95),rgba(190,165,255,0))"></div>
<div class="orb" id="o4" style="left:560px;top:1380px;width:620px;height:620px;background:radial-gradient(closest-side,rgba(255,70,120,.55),rgba(255,70,120,0))"></div>
<div class="orb" id="o5" style="left:-120px;top:700px;width:620px;height:620px;background:radial-gradient(closest-side,rgba(0,136,255,.45),rgba(0,136,255,0))"></div>
<div class="orb" id="o6" style="left:640px;top:60px;width:600px;height:600px;background:radial-gradient(closest-side,rgba(176,38,255,.38),rgba(176,38,255,0))"></div>
<div class="orb sg" id="sgb" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(0,136,255,.40),rgba(0,136,255,0));opacity:1"></div>
<div class="orb sg" id="sgp" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(176,38,255,.38),rgba(176,38,255,0));opacity:0"></div>
<div class="orb sg" id="sgr" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(255,0,68,.30),rgba(255,0,68,0));opacity:0"></div>
</div>
${glass("hp", 90, 96, 900, 196, 46)}
${box({ id: "h-title", cx: 540, cy: 166, w: 860, h: 80, size: 46, color: C.red, html: tx("\\textbf{\\textit{TWO METHODS, ONE ANSWER.}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 226, w: 860, h: 50, size: 38, color: C.purple, html: tx(it("WHICH IS FASTER?")) })}
<div id="h-rule" style="position:absolute;left:480px;top:266px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.06)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;

// ------------------------------------------------------------------ the panels, the hero furniture and the lane furniture
const mk = (id, cx, cy, w, h, size, color, tex, opacity0 = true, m = false, left = false) =>
  box({ id, cx, cy, w, h, size, color, html: tx(tex), m, style: (opacity0 ? "opacity:0;" : "") + (left ? "justify-content:flex-start;" : "") });
const VALUES = ["G_1=4", "G_2=2", "G_3=1", "H_1=0.5", "H_2=0.25"];
const chipsHtml = VALUES.map((v, i) => {
  const cx = 72 + 88 + i * 190;
  return glass("vc" + i, cx - 88, 884, 176, 90, 30, "chip vchip") + box({ id: "vt" + i, cx, cy: 929, w: 176, h: 60, size: 34, color: C.ink, html: tx(v) });
}).join("\n");
const qHtml =
  glass("q", 330, 1040, 420, 130, 40, "chip qchip") +
  box({ id: "q0", cx: 540, cy: 1105, w: 400, h: 100, size: 72, color: C.red, html: tx("C/R=\\,?") });
const tagHtml =
  mk("ht1", 540, 360, 600, 44, 34, C.ink, it("BLOCK DIAGRAM"), false) + mk("ht2", 540, 360, 700, 44, 34, C.ink, it("SIGNAL FLOW GRAPH"), true);

const laneHtml = (ln, y0, name, stepsN, eqs, color) => {
  const strip = glass("strip" + ln, 84, y0 + LANE_H - 12 - 56, 912, 56, 28, "strip", "opacity:0;");
  const title = mk("t" + ln, 84 + 260, y0 + 34, 520, 40, 30, color, it(name), true, false, true);
  const counters = Array.from({ length: stepsN + 2 }, (_, i) =>
    mk(`s${ln}${i}`, 880, y0 + 34, 250, 40, 32, i === stepsN + 1 ? BT : C.ink, it(i === 0 ? "READY" : i === stepsN + 1 ? "DONE" : `STEP ${i} / ${stepsN}`), true),
  ).join("");
  const eqHtml = eqs.map((e, i) => mk(`e${ln}${i}`, 540, y0 + LANE_H - 12 - 28, 900, 56, e[1], e[2] || C.ink, e[0], true, true)).join("");
  return `<div id="lane${ln}" data-layout-ignore-wrap="1">${strip}${title}${counters}${eqHtml}</div>`;
};
const lanes =
  laneHtml(
    "A",
    LANE_A.y,
    "ROUTE A: REDUCE THE DIAGRAM",
    3,
    [
      ["C/R=\\,?", 44],
      ["G_2/(1+G_2H_1)=2/(1+1)=1", 42],
      ["C=1\\cdot\\left[G_1(R-H_2C)+G_3R\\right]=5R-C", 38],
      ["2C=5R\\ \\Rightarrow\\ C/R=2.5", 44, BT],
    ],
    BT,
  ) +
  laneHtml(
    "B",
    LANE_B.y,
    "ROUTE B: MASON'S RULE",
    4,
    [
      ["C/R=\\,?", 44],
      ["P_1=G_1G_2=8,\\ \\ P_2=G_3G_2=2", 40],
      ["L_1=-G_2H_1=-1,\\ \\ L_2=-G_1G_2H_2=-2", 38],
      ["\\Delta=1+1+2=4,\\ \\ \\Delta_1=\\Delta_2=1", 40],
      ["C/R=(8+2)/4=2.5", 44, BT],
    ],
    C.purple,
  );
const panels = glass("pa", HERO.x, HERO.y, HERO.w, HERO.h, 44) + glass("pb", LANE_B.x, LANE_B.y, LANE_B.w, LANE_B.h, 44, "", "opacity:0;");

// ------------------------------------------------------------------ the captions of the four stages (the first is on screen in the first frame)
const CY_CNT = 1305,
  CY_FM = 1390;
const mkC = (id, tex, color, size, hidden) =>
  box({ id, cx: 540, cy: CY_CNT, w: 860, h: 90, size, color, html: tx(tex), m: true, style: hidden ? "opacity:0" : "" });
const mkF = (id, tex, size, hidden) =>
  box({ id, cx: 540, cy: CY_FM, w: 880, h: 100, size, color: BT, html: tx(tex), m: true, style: hidden ? "opacity:0" : "" });
const bn = (id, l1, l2, op, col) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2" style="color:${col}">${tx(l2)}</div></div>`;
const CAP = {
  1: {
    c: [it("ONE SYSTEM: TWO SUMS, TWO FEEDBACKS"), C.red, 38],
    f: ["G_1=4,\\ G_2=2,\\ G_3=1,\\ H_1=0.5,\\ H_2=0.25", 38],
    b: [it("THE SAME DIAGRAM, TWO WAYS TO SOLVE IT"), it("FIND THE GAIN FROM R TO C")],
  },
  2: {
    c: [it("THE DIAGRAM BECOMES A GRAPH"), C.purple, 40],
    f: ["x_2=G_1x_1+G_3R-H_1C", 46],
    b: [it("EVERY BLOCK BECOMES A BRANCH GAIN"), it("EVERY SUM BECOMES A NODE")],
  },
  3: {
    c: [it("THE RACE: REDUCE VS MASON"), BT, 40],
    f: ["T=\\tfrac{\\sum P_k\\Delta_k}{\\Delta}", 52],
    b: [it("ROUTE A: REDUCE THE DIAGRAM, 3 STEPS"), it("ROUTE B: PATHS AND LOOPS, 4 STEPS")],
  },
  4: {
    c: [it("BOTH LAND ON 2.5"), C.red, 40],
    f: ["C/R=2.5", 60],
    b: [it("SAME SYSTEM, TWO ROUTES"), it("ONE ANSWER")],
  },
};
const GS = [1, 2, 3, 4];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join("");
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0, STAGECOL[g])).join("\n");
const banner = `<div id="banner" class="glass" style="left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px"><i class="tint" style="background:rgba(255,0,68,.10)"></i><i class="sp"></i><i class="sh"></i>${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap, a step cue for every lane step
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}

// ------------------------------------------------------------------ guards
const allHtml = [header, panels, chipsHtml, qHtml, tagHtml, lanes, counters, formulas, banner].join("");
if (/class="[^"]*\b(mathbf|mathrm|mathbb|mathsf|mathtt|textrm|textsf|texttt)\b/.test(allHtml)) throw new Error("upright / bold math style found");
const boldCount = (allHtml.match(/class="[^"]*\btextbf\b/g) || []).length;
if (boldCount !== 1) throw new Error("expected exactly one \\textbf (the header title), found " + boldCount);
if (Object.keys(L).length) {
  for (const [k, v] of Object.entries(L)) if (v.w > 900) throw new Error(`${k} is ${v.w}px wide, limit 900`);
  console.log("layout ok: every measured formula fits");
}
console.log("typography ok: no \\mathbf / \\mathrm / upright math; one \\textbf (title only)");

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
const SCHED = { dur: DUR, T, swaps: SWAPS, cues: CUES, sys: SYS };
fs.writeFileSync(new URL("./assets/sched.json", import.meta.url), JSON.stringify(SCHED));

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
html,body{background:#F3F5FC;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;overflow:hidden;background-color:#F3F5FC;
  background-image:linear-gradient(rgba(110,130,190,.10) 2px,transparent 2px),linear-gradient(90deg,rgba(110,130,190,.10) 2px,transparent 2px),
    radial-gradient(1000px 1000px at 0% 0%,#FFC6DC 0%,rgba(255,198,220,0) 62%),
    radial-gradient(900px 1100px at 100% 38%,#B9DCFF 0%,rgba(185,220,255,0) 64%),
    radial-gradient(1100px 1000px at 0% 100%,#D6C7FF 0%,rgba(214,199,255,0) 64%);
  background-size:60px 60px,60px 60px,100% 100%,100% 100%,100% 100%}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.orb{position:absolute;border-radius:50%}
.glass{position:absolute;overflow:hidden;
  background:linear-gradient(135deg,rgba(255,255,255,.66) 0%,rgba(255,255,255,.30) 48%,rgba(255,255,255,.44) 100%);
  -webkit-backdrop-filter:blur(26px) saturate(1.7);backdrop-filter:blur(26px) saturate(1.7);
  border:1.5px solid rgba(255,255,255,.78);
  box-shadow:0 34px 60px -26px rgba(70,80,170,.36),0 10px 22px -10px rgba(70,80,170,.22),inset 0 2px 0 rgba(255,255,255,.95),inset 0 -2px 0 rgba(255,255,255,.35),inset 0 0 46px rgba(255,255,255,.28)}
.glass>i{position:absolute;display:block;pointer-events:none}
.glass>i.tint{left:0;top:0;right:0;bottom:0;background:rgba(255,255,255,0)}
.glass>i.sp{left:0;top:0;right:0;bottom:0;background:radial-gradient(120% 70% at 12% -8%,rgba(255,255,255,.75),rgba(255,255,255,0) 58%),radial-gradient(90% 60% at 100% 112%,rgba(255,255,255,.35),rgba(255,255,255,0) 60%)}
.glass>i.sh{left:0;top:-12%;width:30%;height:124%;background:linear-gradient(100deg,rgba(255,255,255,0),rgba(255,255,255,.7) 50%,rgba(255,255,255,0));transform:translateX(-300%) skewX(-18deg)}
.chip,.strip{box-shadow:0 18px 30px -16px rgba(70,80,170,.34),0 6px 12px -6px rgba(70,80,170,.2),inset 0 2px 0 rgba(255,255,255,.95),inset 0 -2px 0 rgba(255,255,255,.35),inset 0 0 30px rgba(255,255,255,.3)}
/* only the three big panels use a real backdrop blur: twelve of them on screen made the renderer drop the banner on some frames; the small pieces sit over soft pastel anyway */
.chip,.strip,#banner{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.84) 0%,rgba(255,255,255,.56) 52%,rgba(255,255,255,.72) 100%)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{border-radius:30px;border:2px solid rgba(255,0,68,.5)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:${C.ink};white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(20,33,61,.84);line-height:1.15}
.ba .l2{font-size:38px;line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, T, SWAPS, CUES, STAGECOL, STAGEGLOW, SYS, HERO, LANE_A, LANE_B, WORLD, VIEW, COL: C };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Block Diagram vs Mason</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
${panels}
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${tagHtml}
${chipsHtml}
${qHtml}
${lanes}
${counters}
${formulas}
${banner}
<div id="wash" data-layout-ignore style="position:absolute;left:0;top:0;width:1080px;height:1920px;pointer-events:none;opacity:1;background:radial-gradient(90% 60% at 50% 22%,rgba(255,0,68,.16),rgba(176,38,255,.10) 55%,rgba(0,136,255,.0))"></div>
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
fs.writeFileSync(new URL("./index.html", import.meta.url), page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"));
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./dist/index.html", import.meta.url), page("vendor/gsap/gsap.min.js"));
fs.cpSync(new URL("./vendor/gsap/", import.meta.url), new URL("./dist/vendor/gsap/", import.meta.url), { recursive: true });
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), { recursive: true });
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
