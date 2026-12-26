// A SIGNAL CHASING ITS OWN TAIL: THE SELF-LOOP OF A SIGNAL FLOW GRAPH (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// A node with a self-loop of gain L: y[n] = r[n] + L y[n-1]. An impulse that enters the node comes round the loop again and again: lap n has size L^n.
// The laps added head to tail are the partial sums S_N = (1 - L^(N+1)) / (1 - L); for |L| < 1 they land on the closed-loop gain 1 / (1 - L) = 1 / Delta
// (Mason's rule with a single loop), for |L| >= 1 they never settle. Three graphs run side by side with loop gains L_k = c_k L(t) (c = 0.65, -1.15, 1.5), and L(t)
// breathes (two sines with 2 and 3 whole periods in the loop): the first loop is always stable, the second and the third cross the |L| = 1 edge now and then.
// The signal goes round every LAP = 0.6 s (the lap index cycles 0..9 three times in the loop). The build asserts the recursion against L^n, the partial sums against the
// closed form and their limit, the node equations solved by Gaussian elimination against 1 / (1 - L), divergence for |L| >= 1, and the camera (never still).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 18.0;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1

// ------------------------------------------------------------------ the gain knob and the laps
const LP = { A1: 0.8, n1: 2, p1: 0.9, A2: 0.35, n2: 3, p2: 2.1 };
const CK = [0.65, -1.15, 1.5]; // the loop gains of the three graphs are CK[k] * L(t)
const Lbase = (t) =>
  LP.A1 * Math.sin((TAU2 * LP.n1 * t) / DUR + LP.p1) +
  LP.A2 * Math.sin((TAU2 * LP.n2 * t) / DUR + LP.p2);
const Lk = (k, t) => CK[k] * Lbase(t);
const LAP = 0.6; // seconds a lap takes
const NLAP = 10; // laps drawn (n = 0 .. 9)
const LAPOFF = 3.0; // the lap cycle starts at t = 3 s (a whole number of laps), so the cycle wraps in the middle of the film, never on the loop point
const lapClock = (t) => ((((t % DUR) + DUR) % DUR) + LAPOFF) / LAP + 1e-9;
const lapIndex = (t) => Math.floor(lapClock(t)) % NLAP;
const smoothstep = (x) => {
  const u = Math.min(1, Math.max(0, x));
  return u * u * (3 - 2 * u);
};
const cycleFade = (t) => {
  // the series is drawn afresh at the start of each lap cycle: it fades out over the last 0.3 s of the cycle and back in over the first 0.3 s
  const c = (lapClock(t) % NLAP) / NLAP;
  return smoothstep(c / 0.05) * smoothstep((1 - c) / 0.05);
};
const Sn = (L, N) => {
  // the partial sum of L^n, n = 0 .. N, by direct addition
  let s = 0,
    p = 1;
  for (let n = 0; n <= N; n++) {
    s += p;
    p *= L;
  }
  return s;
};

// ------------------------------------------------------------------ the camera: five poses, never still
const POSES = {
  wide: [540, 700, 1.0], // [centre x, centre y (canvas px), zoom]: three rows, the graph on the left and the laps on the right, all in view
  graphs: [350, 700, 1.3], // the three graphs
  laps: [740, 700, 1.3], // the three number lines
  top: [540, 480, 1.12], // rows 1 and 2
  bottom: [540, 900, 1.12], // rows 2 and 3
};
const HOLDS = [
  ["wide", 0, 1.2],
  ["graphs", 2.2, 4.0],
  ["laps", 5.2, 8.0],
  ["top", 9.2, 10.8],
  ["bottom", 12.0, 13.8],
  ["wide", 15.0, 18.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "graphs", 1.2, 2.2, "ez"],
  ["graphs", "laps", 4.0, 5.2, "ezE"],
  ["laps", "top", 8.0, 9.2, "ez"],
  ["top", "bottom", 10.8, 12.0, "ezE"],
  ["bottom", "wide", 13.8, 15.0, "ez"],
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
const DRIFT = { ax: 14, fx: 2, px: 0.6, ay: 10, fy: 3, py: 1.9, az: 0.03, fz: 2, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages of the captions (by time): each is a law that holds at every instant of the film
const SWAPS = [
  [3.4, 2],
  [6.4, 3],
  [9.6, 4],
  [11.6, 5],
  [13.3, 1],
]; // [time, caption id]; the last one returns to the first caption

// the node equations of the graph R -> x -> C with a self-loop L at x, solved by Gaussian elimination (unknowns x, C; input R = 1)
const solveSFG = (L) => {
  const A = [
    [1 - L, 0, 1], // x - L x = R
    [-1, 1, 0], // C - x = 0
  ];
  for (let i = 0; i < 2; i++) {
    let piv = i;
    for (let r = i + 1; r < 2; r++) if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
    [A[i], A[piv]] = [A[piv], A[i]];
    for (let r = 0; r < 2; r++)
      if (r !== i) {
        const f = A[r][i] / A[i][i];
        for (let c = 0; c < 3; c++) A[r][c] -= f * A[i][c];
      }
  }
  return A[1][2] / A[1][1]; // C / R
};

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 5;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  // 1. the loop recursion y[n] = r[n] + L y[n-1] with an impulse gives L^n; the partial sums equal the closed form
  for (let q = 0; q < 300; q++) {
    const L = (rnd() - 0.5) * 3.2;
    let y = 0,
      s = 0;
    for (let n = 0; n < 12; n++) {
      y = (n === 0 ? 1 : 0) + L * y;
      near(y, Math.pow(L, n), 1e-9, `lap ${n} is L^n at L = ${L}`);
      s += y;
      if (Math.abs(L - 1) > 1e-3)
        near(s, (1 - Math.pow(L, n + 1)) / (1 - L), 1e-8, `S_${n} at L = ${L}`);
      near(s, Sn(L, n), 1e-9, "partial sum by addition");
    }
  }
  // 2. stable loops settle at 1 / (1 - L) (the node equations by elimination agree), unstable ones do not
  for (let q = 0; q < 300; q++) {
    const L = (rnd() - 0.5) * 1.9; // |L| < 0.95
    near(solveSFG(L), 1 / (1 - L), 1e-12, "elimination gives 1 / (1 - L) at L = " + L);
    near(Sn(L, 2000), 1 / (1 - L), 1e-6, "the series converges to 1 / (1 - L) at L = " + L);
    near(
      Sn(L, 9) - 1 / (1 - L),
      -Math.pow(L, 10) / (1 - L),
      1e-9,
      "the residual after ten laps is -L^10 / (1 - L)",
    );
  }
  for (let q = 0; q < 200; q++) {
    const L = (1 + rnd() * 0.8) * (rnd() < 0.5 ? 1 : -1); // 1 <= |L| < 1.8
    if (!(Math.abs(Math.pow(L, 9)) >= 1)) fail("a loop with |L| >= 1 does not grow");
    if (!(Math.abs(Sn(L, 40)) > Math.abs(Sn(L, 9)) * 0.99 || Math.abs(Sn(L, 40)) > 20))
      fail("the partial sums of an unstable loop must not settle, L = " + L);
  }
  near(Sn(1, 9), 10, 1e-12, "at L = 1 the sum is the lap count");
  // alternating signs for a negative gain
  for (let q = 0; q < 100; q++) {
    const L = -(0.1 + rnd() * 1.2);
    for (let n = 0; n < 9; n++)
      if (!(Math.pow(L, n) * Math.pow(L, n + 1) < 0)) fail("laps alternate in sign when L < 0");
  }
  // 3. the knob: periodic by construction (2 and 3 whole periods), same value and slope at both ends, every row's regime occurs, and the speed
  near(Lbase(0), Lbase(DUR), 1e-12, "L closes");
  const eps = 1e-6;
  near(
    (Lbase(eps) - Lbase(0)) / eps,
    (Lbase(DUR) - Lbase(DUR - eps)) / eps,
    1e-3,
    "L has the same slope at both ends",
  );
  const frac = [0, 0, 0];
  let rmax = 0;
  const NT = Math.round(DUR * 60);
  for (let i = 0; i <= NT; i++) {
    const t = i / 60;
    for (let k = 0; k < 3; k++) if (Math.abs(Lk(k, t)) >= 1) frac[k]++;
    rmax = Math.max(rmax, Math.abs(Lbase((i + 1) / 60) - Lbase(t)) * 60);
  }
  const share = frac.map((x) => x / (NT + 1));
  if (!(share[0] === 0)) fail("the first loop must always be stable");
  if (!(share[1] > 0.1 && share[1] < 0.5 && share[2] > 0.2 && share[2] < 0.6))
    fail("the unstable shares of loops 2 and 3 are off: " + share.join(", "));
  if (!(rmax > 0.5 && rmax < 1.5)) fail("the speed of L is off: " + rmax);
  // the lap clock: whole laps and whole cycles in the loop
  near(DUR / LAP, Math.round(DUR / LAP), 1e-12, "a whole number of laps in the loop");
  if (Math.round(DUR / LAP) % NLAP !== 0) fail("a whole number of lap cycles in the loop");
  near(LAPOFF / LAP, Math.round(LAPOFF / LAP), 1e-12, "the cycle offset is a whole number of laps");
  near(cycleFade(0), cycleFade(DUR), 1e-12, "the fade closes");
  if (!(cycleFade(0) > 0.99 && cycleFade(DUR - 1e-6) > 0.99))
    fail("the series must be fully drawn on the loop point");
  // 4. the camera
  const c0 = cam(0),
    c1 = cam(DUR);
  c0.forEach((v, i) => near(v, c1[i], 1e-9, "the camera closes (" + i + ")"));
  for (let i = 0; i < 3; i++)
    near(
      (cam(eps)[i] - cam(0)[i]) / eps,
      (cam(DUR)[i] - cam(DUR - eps)[i]) / eps,
      1e-3,
      "same slope",
    );
  for (const [p, t0, t1] of HOLDS) {
    if (t1 - t0 < 1.5 && !(t0 === 0 || t1 === DUR))
      fail(`the hold at ${p} lasts only ${t1 - t0} s`);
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
  // 5. the caption schedule
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  // the caption must tell the truth about what is on screen: captions 3 and 5 (stable sums) only while every loop has |L| < 1, caption 4 only while at least one has |L| >= 1
  {
    const capAt = (t) => {
      let k = 1;
      for (const [ts, g] of SWAPS) if (t >= ts + 0.4) k = g;
      return k;
    };
    for (let i = 0; i < DUR * 100; i++) {
      const t = i / 100;
      const sw = SWAPS.some(([ts]) => t >= ts - 0.02 && t < ts + 0.95);
      if (sw) continue;
      const unstable = CK.some((c) => Math.abs(c * Lbase(t)) >= 1);
      const g = capAt(t);
      if (unstable && (g === 3 || g === 5))
        fail("caption " + g + " (stable) while a loop is unstable at t=" + t);
      if (!unstable && g === 4) fail("caption 4 (unstable) while every loop is stable at t=" + t);
    }
  }
  console.log(
    "maths ok: the loop recursion gives L^n and the partial sums equal (1 - L^(N+1)) / (1 - L) (300 gains); the node equations by Gaussian elimination and the series both give 1 / (1 - L) (300 gains), residual after ten laps -L^10 / (1 - L); |L| >= 1 never settles (200 gains), a negative gain alternates; loop gains c = 0.65, -1.15, 1.5 times L(t): |L| >= 1 for " +
      share.map((x) => (100 * x).toFixed(0) + " %").join(", ") +
      " of the loop, L moves at most " +
      rmax.toFixed(2) +
      " per s and closes with value and slope; " +
      Math.round(DUR / LAP) +
      " laps in the loop; the camera closes, flat holds, never slower than " +
      vmin.toFixed(2) +
      " px per frame nor faster than " +
      vmax.toFixed(1) +
      "; swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s",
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
const ROW = { top: [372, 592, 812], h: 200, base: 152 }; // three rows: the baseline of row k is top[k] + 152
const GRAPH = { x0: 170, w: 330, nodeR: 215, nodeX: 335, nodeC: 455, dy: 112, loopR: 32 }; // the signal flow graph: R -> x -> C, a self-loop at x
const NL = { x0: 560, w: 370, ox: 620, sc: 58, dy: 112 }; // the number line of the laps: value 0 at ox, 58 px a unit
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{A SIGNAL CHASING ITS TAIL}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THE SELF-LOOP OF A SIGNAL FLOW GRAPH")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("BASE LOOP GAIN ") + "L", C.white),
  lab("lSg", 540, 1138, 290, 24, it("STABLE LOOPS"), C.white),
  lab("lMg", 840, 1138, 290, 24, it("LAP ") + "n", C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the five stages (the first is on screen in the first frame)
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
const CAP = {
  1: {
    c: [it("A SIGNAL CHASING ITS OWN TAIL"), C.red, 40],
    f: ["y_n=r_n+L\\,y_{n-1}", 54],
    b: [
      it("THE LOOP FEEDS THE NODE BACK TO ITSELF"),
      it("EVERY LAP IS ") + "L" + it(" TIMES THE LAST"),
    ],
  },
  2: {
    c: [it("THE LAPS ADD UP, HEAD TO TAIL"), C.blue, 40],
    f: ["\\sum_{n=0}^{N}L^{n}", 56],
    b: [it("EACH ARC IS ONE LAP OF THE SIGNAL"), it("THE END OF THE LAST ARC IS THE SUM")],
  },
  3: {
    c: ["|L|<1" + it(": THE SUM SETTLES AT ") + "1/(1-L)", C.purple, 40],
    f: ["\\sum_{n=0}^{\\infty}L^{n}=\\tfrac{1}{1-L}", 52],
    b: [it("THE DASHED LINE IS THE CLOSED-LOOP GAIN"), it("THE ARCS SHRINK AND LAND ON IT")],
  },
  4: {
    c: ["|L|\\ge1" + it(": THE ARCS GROW, NO SUM"), C.red, 40],
    f: ["|L|\\ge1\\ \\Rightarrow\\ \\infty", 54],
    b: [it("THE SIGNAL GAINS ON EVERY LAP"), it("THAT LOOP IS UNSTABLE")],
  },
  5: {
    c: [it("THE SAME ANSWER AS MASON: ") + "1/\\Delta", C.blue, 40],
    f: ["\\tfrac{C}{R}=\\tfrac{1}{\\Delta},\\ \\Delta=1-L", 50],
    b: [it("ONE LOOP, ONE FORMULA"), it("STABLE EXACTLY WHEN ") + "|L|<1"],
  },
};
const GS = [1, 2, 3, 4, 5];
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

// ------------------------------------------------------------------ the music-box notes: when the width crosses 0.5 s (low note) and 1.4 s (high note)
const EDGES = [];
{
  const bells = CUES.map((c) => c[0]);
  for (let i = 0; i < Math.round(DUR / LAP); i++) {
    const te = ((((i + 0.5) * LAP - LAPOFF) % DUR) + DUR) % DUR; // half a lap off the seam: no note sits on the loop point
    if (te < 0.25 || te > DUR - 0.25) continue;
    if (bells.some((b) => Math.abs(b - te) < 0.25)) continue;
    EDGES.push([Math.round(te * 1000) / 1000, lapIndex(te)]);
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
console.log("music-box notes at the laps of the first graph: " + EDGES.length);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, LP, CK, LAP, NLAP, EDGES, swaps: SWAPS, cues: CUES }),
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
  LP,
  CK,
  LAP,
  NLAP,
  LAPOFF,
  ROW,
  GRAPH,
  NL,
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
<title>Signal Flow Loop</title>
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
