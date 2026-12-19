// FOURIER SERIES: ANY REPEATING WAVE IS A RECIPE OF SINES (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// Rows of sines k = 1..5 (red) add up to the wave on top (blue, ideal wave dashed purple); bars show the size of all 15 sines of the recipe.
// Recipes: square a_k = 4/(pi k) (k odd), triangle a_k = 8 (-1)^((k-1)/2) / (pi^2 k^2) (k odd), sawtooth a_k = (2/(pi k)) (-1)^(k+1) (all k).
// Stage order: one sine -> sines join one by one (square) -> same sines, other sizes (triangle) -> even sines too (sawtooth) -> back to square, sines leave -> one sine.
// n(t) (how many sines are in), the recipe mix p(t) and the scroll phase are closed-form functions of the wrapped time, so the film is exactly periodic.
// The error shown is the rms difference to the ideal wave over one period, in percent of the rms of the ideal wave (Parseval check at build).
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
const wrap = (t) => ((t % DUR) + DUR) % DUR;
const ss = (x) => {
  const u = Math.min(1, Math.max(0, x));
  return u * u * (3 - 2 * u);
};

// ------------------------------------------------------------------ the recipes
const KMAX = 15;
const aSq = (k) => (k % 2 ? 4 / (Math.PI * k) : 0);
const aTri = (k) => (k % 2 ? (8 / (Math.PI * Math.PI * k * k)) * (((k - 1) / 2) % 2 ? -1 : 1) : 0);
const aSaw = (k) => (2 / (Math.PI * k)) * (k % 2 ? 1 : -1);
const REC = [aSq, aTri, aSaw];
const NAMES = ["SQUARE", "TRIANGLE", "SAWTOOTH"];
const tSq = (x) => Math.sign(Math.sin(x));
const tTri = (x) => (2 / Math.PI) * Math.asin(Math.sin(x));
const tSaw = (x) => ((((x + Math.PI) % TAU2) + TAU2) % TAU2) / Math.PI - 1;
const MS = [1, 1 / 3, 1 / 3]; // mean square of each ideal wave

const NSTART = 1.0,
  NEND = 5.0,
  NFALL0 = 14.4,
  NFALL1 = 16.4;
const nOf = (t) => {
  const x = wrap(t);
  if (x < NSTART) return 1;
  if (x < NEND) return 1 + (KMAX - 1) * ez((x - NSTART) / (NEND - NSTART));
  if (x < NFALL0) return KMAX;
  if (x < NFALL1) return 1 + (KMAX - 1) * (1 - ez((x - NFALL0) / (NFALL1 - NFALL0)));
  return 1;
};
const MORPH = [
  [6.8, 8.4, 0, 1], // square -> triangle
  [9.8, 11.4, 1, 2], // triangle -> sawtooth
  [12.8, 14.4, 2, 0], // sawtooth -> square
];
const pOf = (t) => {
  const x = wrap(t);
  let cur = 0;
  for (const [t0, t1, a, b] of MORPH) {
    if (x >= t1) cur = b;
    else if (x >= t0) {
      const e = ez((x - t0) / (t1 - t0));
      const p = [0, 0, 0];
      p[a] = 1 - e;
      p[b] += e;
      return p;
    }
  }
  const p = [0, 0, 0];
  p[cur] = 1;
  return p;
};
const wk = (n, k) => ss(n - k + 1);
const coef = (t, k) => {
  const p = pOf(t);
  return (p[0] * aSq(k) + p[1] * aTri(k) + p[2] * aSaw(k)) * wk(nOf(t), k);
};
// rms difference between the sum and the ideal wave over one period, in percent of the rms of the ideal wave
const NG = 512;
const errPct = (t) => {
  const p = pOf(t),
    a = [];
  for (let k = 1; k <= KMAX; k++) a.push(coef(t, k));
  let se = 0,
    st = 0;
  for (let j = 0; j < NG; j++) {
    const x = (TAU2 * (j + 0.5)) / NG;
    let S = 0;
    for (let k = 1; k <= KMAX; k++) S += a[k - 1] * Math.sin(k * x);
    const T = p[0] * tSq(x) + p[1] * tTri(x) + p[2] * tSaw(x);
    se += (S - T) * (S - T);
    st += T * T;
  }
  return 100 * Math.sqrt(se / st);
};
const SCROLL = 3; // periods of the wave that pass in the film (phase = 2 pi * SCROLL * t / DUR)
const PH = (t) => TAU2 * (((SCROLL * t) / DUR) % 1);

(function assertMaths() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // the series converge to the ideal waves (away from the jumps)
  const ser = (r, x, K) => {
    let s = 0;
    for (let k = 1; k <= K; k++) s += REC[r](k) * Math.sin(k * x);
    return s;
  };
  for (const x of [0.4, 1.0, 1.5707963, 2.2, 2.9])
    near(ser(0, x, 4001), tSq(x), 2e-3, "square series at " + x);
  for (const x of [-3.0, -1.7, -0.3, 0.0, 0.8, 1.6, 2.5, 3.0]) {
    near(ser(1, x, 801), tTri(x), 1e-4, "triangle series at " + x);
    near(ser(2, x, 8001), tSaw(x), 2e-3, "sawtooth series at " + x);
  }
  // the structure the captions state
  if (!(aSq(2) === 0 && aSq(4) === 0 && aSq(6) === 0)) fail("square wave has no even sines");
  near(aSq(3) / aSq(1), 1 / 3, 1e-12, "square: a3/a1 = 1/3");
  near(aSq(5) / aSq(1), 1 / 5, 1e-12, "square: a5/a1 = 1/5");
  near(aTri(3) / aTri(1), -1 / 9, 1e-12, "triangle: a3/a1 = -1/9");
  near(aTri(5) / aTri(1), 1 / 25, 1e-12, "triangle: a5/a1 = 1/25");
  if (!(Math.abs(aSaw(2)) > 0.1 && Math.abs(aSaw(4)) > 0.1)) fail("sawtooth uses the even sines");
  // Parseval: the measured rms error with 15 sines equals the tail of the recipe
  const tail = [0, 1, 2].map((r) => {
    let s = 0;
    for (let k = KMAX + 1; k <= 200001; k++) s += REC[r](k) ** 2 / 2;
    return 100 * Math.sqrt(s / MS[r]);
  });
  const meas = [6.0, 9.0, 12.0].map(errPct);
  meas.forEach((m, r) =>
    near(m, tail[r], 2e-2, "Parseval, " + NAMES[r] + ": " + m + " vs " + tail[r]),
  );
  globalThis.__ERR = meas;
  // closure: everything is a function of the wrapped time, with the same value and slope at both ends
  near(nOf(0), nOf(DUR), 1e-12, "n closes");
  near(nOf(0), 1, 1e-12, "the film starts and ends on one sine");
  const p0 = pOf(0),
    p1 = pOf(DUR);
  p0.forEach((v, i) => near(v, p1[i], 1e-12, "recipe mix closes"));
  near(PH(DUR) % TAU2, 0, 1e-9, "the scroll closes: a whole number of periods");
  for (const t of [0, 0.5, 1.0]) near(errPct(t), errPct(t + DUR), 1e-9, "error closes");
  // the stages: how many sines are in, which recipe is on
  for (let t = NEND; t <= NFALL0; t += 0.05)
    near(nOf(t), KMAX, 1e-12, "all 15 sines are in from 5 s to 14.4 s");
  for (let t = 0; t <= NSTART; t += 0.05) near(nOf(t), 1, 1e-12, "one sine at the start");
  for (let t = NFALL1; t < DUR; t += 0.05) near(nOf(t), 1, 1e-12, "one sine at the end");
  near(pOf(9.0)[1], 1, 1e-12, "triangle hold");
  near(pOf(12.0)[2], 1, 1e-12, "sawtooth hold");
  near(pOf(6.0)[0], 1, 1e-12, "square hold");
  // the error with one sine, and the ordering the captions claim: smooth waves need fewer sines
  if (!(meas[1] < 1.0 && meas[0] > 10 && meas[2] > 10)) fail("error ordering: " + meas);
  globalThis.__MEAS = meas;
  console.log(
    "maths ok: series converge, Parseval tail matches the measured rms error (15 sines: square " +
      meas[0].toFixed(1) +
      "%, triangle " +
      meas[1].toFixed(1) +
      "%, sawtooth " +
      meas[2].toFixed(1) +
      "%); the loop closes (n, recipe, scroll, error)",
  );
})();
const MEAS = globalThis.__MEAS;
const pct = (v) => v.toFixed(1) + "%";

// ------------------------------------------------------------------ the camera: three poses, never still
const POSES = {
  ov: [518, 650, 1.0], // [centre x, centre y (canvas px), zoom]: the whole picture
  a: [518, 598, 1.06],
  b: [518, 672, 1.06],
};
const HOLDS = [
  ["ov", 0, 1.2],
  ["a", 2.0, 5.0],
  ["b", 5.8, 8.2],
  ["a", 9.0, 12.0],
  ["b", 12.8, 14.8],
  ["ov", 15.8, 18.0],
];
const ezE = (x) => {
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["ov", "a", 1.2, 2.0, "ez"],
  ["a", "b", 5.0, 5.8, "ez"],
  ["b", "a", 8.2, 9.0, "ez"],
  ["a", "b", 12.0, 12.8, "ez"],
  ["b", "ov", 14.8, 15.8, "ez"],
];
const baseCam = (t) => {
  const x = wrap(t);
  for (const [a, b, t0, t1, f] of MOVES)
    if (x >= t0 && x < t1) {
      const e = EASE[f]((x - t0) / (t1 - t0));
      return POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
    }
  for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
  throw new Error("no camera state at " + x);
};
const DRIFT = { ax: 18, fx: 4, px: 0.6, ay: 12, fy: 5, py: 1.9, az: 0.035, fz: 4, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages: caption ids by time
const SWAPS = [
  [1.2, 2],
  [6.4, 3],
  [9.4, 4],
  [12.4, 5],
  [16.4, 1],
]; // [time, caption id]; the last one returns to the first caption

(function assertFilm() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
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
  for (const z of Object.values(POSES)) if (z[2] > 1.16) fail("zoom above 1.16");
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8) fail("the last swap leaves no time to settle");
  const sw = Object.fromEntries(SWAPS.map(([t, g]) => [g, t]));
  const settle = 0.4;
  const end = (g) => (g === 5 ? SWAPS[SWAPS.length - 1][0] : sw[g + 1]);
  // caption 1: one sine and nothing else; caption 2: the square recipe while the sines join; caption 3: the triangle; 4: the sawtooth; 5: sines leave
  for (let t = 0; t < NSTART; t += 0.05) near(nOf(t), 1, 1e-12, "caption 1: one sine");
  for (let t = sw[2] + settle; t < end(2); t += 0.05)
    near(pOf(t)[0], 1, 1e-12, "caption 2: the square recipe");
  if (!(nOf(end(2)) === KMAX)) fail("caption 2: all sines are in before it ends");
  for (let t = end(3) - 1.0; t < end(3); t += 0.05)
    near(pOf(t)[1], 1, 1e-12, "caption 3: the triangle holds at its end");
  for (let t = end(4) - 1.0; t < end(4); t += 0.05)
    near(pOf(t)[2], 1, 1e-12, "caption 4: the sawtooth holds at its end");
  if (!(nOf(sw[5] + settle) === KMAX && nOf(end(5)) === 1))
    fail("caption 5: sines leave while it is on screen");
  if (!(nOf(end(5)) === 1)) fail("sines gone when the last caption returns");
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame, zoom <= 1.15); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; each caption sits on the recipe and the number of sines it names",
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
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{FOURIER SERIES}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("ANY REPEATING WAVE IS A RECIPE OF SINES")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("WAVE"), C.white),
  lab("lSg", 540, 1138, 290, 24, it("SINES IN: ") + "n", C.red),
  lab("lMg", 840, 1138, 290, 24, it("ERROR VS IDEAL"), C.purple),
].join("\n");

// ------------------------------------------------------------------ the captions of the stages (the first is on screen in the first frame)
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
    c: [it("ONE SINE: THE SIMPLEST WAVE"), C.red, 34],
    f: ["y=\\sin(2\\pi f\\,t)", 56],
    b: [it("FOURIER SERIES: ANY WAVE IS A SUM OF SINES"), it("THE ROWS ADD UP TO THE TOP WAVE")],
  },
  2: {
    c: [it("ADD ") + "3f, 5f, 7f" + it(" ...: A SQUARE WAVE"), C.blue, 34],
    f: [
      "y=\\tfrac{4}{\\pi}\\left(\\sin x+\\tfrac{\\sin 3x}{3}+\\tfrac{\\sin 5x}{5}+\\cdots\\right)",
      44,
    ],
    b: [it("EACH NEW SINE SHARPENS THE CORNERS"), it("SIZES 1, 1/3, 1/5 ... NO EVEN ONES")],
  },
  3: {
    c: [it("SAME SINES, OTHER SIZES: A TRIANGLE"), C.purple, 34],
    f: ["a_k=\\frac{8}{\\pi^2 k^2},\\ \\ k=1,3,5,\\ldots", 50],
    b: [
      it("SIZES FALL AS ") + "1/k^2" + it(": A SMOOTH WAVE"),
      it("15 SINES: ERROR ONLY ") + pct(MEAS[1]).replace("%", "\\%"),
    ],
  },
  4: {
    c: [it("ADD THE EVEN ONES TOO: A SAWTOOTH"), C.red, 34],
    f: ["a_k=\\frac{2}{\\pi k},\\ \\ k=1,2,3,\\ldots", 50],
    b: [it("EVERY SINE IS USED"), it("SHARP CORNERS: ERROR ") + pct(MEAS[2]).replace("%", "\\%")],
  },
  5: {
    c: [it("TAKE SINES AWAY AND THE CORNERS FADE"), C.blue, 33],
    f: ["n\\to 1:\\ \\ y\\to a_1\\sin x", 52],
    b: [it("FEWER SINES, MORE ERROR"), it("BACK TO ONE PLAIN SINE")],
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
// the notes of the sound: one soft note at the moment each odd sine joins (n = k - 1/2), one at the middle of each change of recipe
const r05 = (x) => Math.round(x * 20) / 20;
const NOTES = [];
{
  let idx = 0;
  for (let k = 3; k <= KMAX; k += 2) {
    let lo = NSTART,
      hi = NEND;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (nOf(mid) < k - 0.5) lo = mid;
      else hi = mid;
    }
    NOTES.push([r05(lo), idx++]);
  }
  for (const [t0, t1] of MORPH) NOTES.push([r05((t0 + t1) / 2), idx++ % 10]);
  const bells = CUES.map((c) => c[0]);
  for (const [te] of NOTES) {
    if (te < 0.25 || te > DUR - 0.25) throw new Error("a note on the seam: " + te);
    if (bells.some((b) => Math.abs(b - te) < 0.25))
      throw new Error("a note too close to a bell: " + te);
  }
}
// samples of the maths that anim.js must reproduce when the page loads
const CHK = [0.7, 2.9, 6.0, 7.7, 10.6, 13.3, 15.5, 17.2].map((t) => [
  t,
  nOf(t),
  errPct(t),
  ...pOf(t),
  coef(t, 3),
  coef(t, 2),
]);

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

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, NOTES, swaps: SWAPS, cues: CUES }),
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
  KMAX,
  NSTART,
  NEND,
  NFALL0,
  NFALL1,
  MORPH,
  SCROLL,
  NG,
  NAMES,
  CHK,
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
<title>Fourier Series</title>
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
