// SPECTRAL LEAKAGE: WHY ONE TONE SMEARS ACROSS BINS (12.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// A tone x[n] = cos(2 pi c n / N) is cut to N = 32 samples, multiplied by a window w[n] and transformed (DFT, bins k = 0..16).
// Whole cycles (c = 4): one line at k = 4, nothing elsewhere. c = 4.5: the window ends do not meet (the periodic repeat jumps by 1 - cos 2 pi c), and the
// line smears over every bin. The Hann taper w = (1 - beta) + beta (1 - cos(2 pi n / N)) / 2 brings both ends to zero: the jump vanishes and the far leaks fall.
// c(t) and beta(t) are eased holds that start and end at c = 4, beta = 0, so the film closes on itself. The build checks the DFT against the closed form
// (Dirichlet kernel), the Hann identity X_w[k] = (1 - beta/2) X[k] - (beta/4)(X[k-1] + X[k+1]), the jump law, the far leaks, the camera and the captions.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

import { glass as lglass, css as lcss, ORBS } from "../_liquid/lib.mjs";
const C = { red: "#FF0044", blue: "#0072DC", purple: "#B026FF", white: "#14213D" }; // blue = the reading blue on pale glass, white = the ink of the light style
const BLUEG = "#0088FF";
const W = 1080,
  H = 1920,
  DUR = 12.0;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const wrap = (t) => ((t % DUR) + DUR) % DUR;

// ------------------------------------------------------------------ the maths: tone, window, DFT
const N = 32,
  NK = 17; // samples, bins shown (0..16)
const CPER = 4; // c(t) = 4.5 - 0.5 cos(2 pi t / 4): the tone slides between bin 4 and bin 5 every 2 s; whole cycles at t = 0, 2, 4, ..., 12
const BM = [
  [6.9, 8.4, 0, 1],
  [9.6, 11.0, 1, 0],
]; // beta(t)
const seg = (M, t, rest) => {
  const x = wrap(t);
  for (const [a, b, v0, v1] of M) {
    if (x >= a && x < b) return v0 + (v1 - v0) * ez((x - a) / (b - a));
  }
  return rest(x);
};
const cOf = (t) => 4.5 - 0.5 * Math.cos((TAU2 * t) / CPER);
const bOf = (t) => seg(BM, t, (x) => (x < BM[0][0] ? 0 : x < BM[1][0] ? 1 : 0));
const win = (n, b) => 1 - b / 2 - (b / 2) * Math.cos((TAU2 * n) / N); // (1-b) + b*hann
const dft = (c, b) => {
  // |X_k| for k = 0..NK-1 of x_n w_n, n = 0..N-1, plus the complex values
  const re = [],
    im = [];
  for (let k = 0; k < N; k++) {
    let a = 0,
      s = 0;
    for (let n = 0; n < N; n++) {
      const v = Math.cos((TAU2 * c * n) / N) * win(n, b);
      a += v * Math.cos((TAU2 * k * n) / N);
      s -= v * Math.sin((TAU2 * k * n) / N);
    }
    re.push(a);
    im.push(s);
  }
  return { re, im };
};
const sumW = (b) => {
  let s = 0;
  for (let n = 0; n < N; n++) s += win(n, b);
  return s;
};
const specDb = (c, b) => {
  const { re, im } = dft(c, b),
    g = sumW(b);
  const out = [];
  for (let k = 0; k < NK; k++) {
    const a = (2 * Math.hypot(re[k], im[k])) / g;
    out.push(20 * Math.log10(Math.max(a, 1e-15)));
  }
  return out;
};
const FLOOR = -90;
const farLeak = (c, b) => {
  const d = specDb(c, b);
  let m = -300;
  for (let k = 0; k < NK; k++) if (Math.abs(k - c) >= 3.5) m = Math.max(m, d[k]);
  return m;
};
const jumpOf = (c, b) => (1 - b) * Math.abs(1 - Math.cos(TAU2 * c));

(function assertMaths() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. whole cycles: one line of height 1 at k = 4 and nothing else
  const d4 = specDb(4, 0);
  near(d4[4], 0, 1e-9, "the line at c = 4 has height 1");
  for (let k = 0; k < NK; k++) if (k !== 4 && !(d4[k] < -250)) fail("leak at c = 4, bin " + k);
  // 2. the DFT against the closed form X_k = (D(c - k) + D(-c - k)) / 2 with the Dirichlet kernel, for random c and all k (rectangular window)
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const D = (dl) => {
    if (Math.abs(dl - Math.round(dl)) < 1e-12 && Math.round(dl) % N === 0) return [N, 0];
    const m = Math.sin(Math.PI * dl) / Math.sin((Math.PI * dl) / N),
      ph = (Math.PI * dl * (N - 1)) / N;
    return [m * Math.cos(ph), m * Math.sin(ph)];
  };
  for (let r = 0; r < 40; r++) {
    const c = 0.3 + rnd() * 15.4;
    const { re, im } = dft(c, 0);
    for (let k = 0; k < N; k++) {
      const a = D(c - k),
        b = D(-c - k);
      near(re[k], (a[0] + b[0]) / 2, 1e-9, "Dirichlet closed form (re)");
      near(im[k], (a[1] + b[1]) / 2, 1e-9, "Dirichlet closed form (im)");
    }
  }
  // 3. the Hann blend: X_w[k] = (1 - beta/2) X[k] - (beta/4)(X[k-1] + X[k+1]) on the circle of N bins
  for (let r = 0; r < 30; r++) {
    const c = 0.5 + rnd() * 15,
      b = rnd();
    const x0 = dft(c, 0),
      xw = dft(c, b);
    for (let k = 0; k < N; k++) {
      const km = (k + N - 1) % N,
        kp = (k + 1) % N;
      near(
        xw.re[k],
        (1 - b / 2) * x0.re[k] - (b / 4) * (x0.re[km] + x0.re[kp]),
        1e-9,
        "Hann identity (re)",
      );
      near(
        xw.im[k],
        (1 - b / 2) * x0.im[k] - (b / 4) * (x0.im[km] + x0.im[kp]),
        1e-9,
        "Hann identity (im)",
      );
    }
  }
  // 4. the jump at the join of the periodic repeat: |w x at N - w x at 0| = (1 - beta) |1 - cos 2 pi c|
  for (let r = 0; r < 30; r++) {
    const c = 0.2 + rnd() * 15,
      b = rnd();
    const x0 = win(0, b) * 1,
      xN = win(N, b) * Math.cos(TAU2 * c);
    near(Math.abs(xN - x0), jumpOf(c, b), 1e-9, "the jump law");
  }
  // 5. the stages
  near(jumpOf(4, 0), 0, 1e-12, "no jump at c = 4");
  near(jumpOf(4.5, 0), 2, 1e-12, "jump 2 at c = 4.5 (x = 1 against x = -1)");
  near(jumpOf(4.5, 1), 0, 1e-12, "no jump under the full Hann taper");
  const fr = farLeak(4.5, 0),
    fh = farLeak(4.5, 1);
  if (!(fr > -32)) fail("the rectangular far leak is too small to see: " + fr);
  if (!(fh < fr - 20)) fail(`Hann must cut the far leak by 20 dB at least: ${fr} -> ${fh}`);
  if (!(farLeak(4, 0) < -250)) fail("no far leak at c = 4");
  // the whole c(t), beta(t) closes: same values and slopes at both ends
  near(cOf(0), cOf(DUR), 1e-12, "c closes");
  near(bOf(0), bOf(DUR), 1e-12, "beta closes");
  for (const f of [cOf, bOf]) {
    const e = 1e-6;
    near((f(e) - f(0)) / e, (f(DUR) - f(DUR - e)) / e, 1e-5, "slope closes");
  }
  // c and beta are continuous (no jump in the eased moves)
  let mx = 0;
  for (let i = 0; i < DUR * 60; i++) {
    mx = Math.max(
      mx,
      Math.abs(cOf((i + 1) / 60) - cOf(i / 60)),
      Math.abs(bOf((i + 1) / 60) - bOf(i / 60)),
    );
  }
  if (!(mx < 0.02)) fail("c or beta jumps: " + mx);
  console.log(
    `maths ok: c = 4 -> one line (others < -250 dB); DFT = Dirichlet closed form (40 random c); Hann identity (30 random); jump = (1-beta)|1-cos 2 pi c| (30 random); c = 4.5: jump ${jumpOf(4.5, 0).toFixed(2)}, far leak ${fr.toFixed(1)} dB -> Hann ${fh.toFixed(1)} dB (jump ${jumpOf(4.5, 1).toFixed(2)})`,
  );
})();

// ------------------------------------------------------------------ the camera: four poses, never still
const POSES = {
  wide: [540, 700, 1.0], // [centre x, centre y (canvas px), zoom]: the signal and the spectrum
  spec: [540, 880, 1.1], // the spectrum
  tl: [400, 540, 1.15], // the left end of the window
  tr: [680, 540, 1.15], // the right end of the window
};
const HOLDS = [
  ["wide", 0, 0.5],
  ["spec", 1.2, 2.8],
  ["tl", 3.7, 4.2],
  ["tr", 5.2, 5.5],
  ["wide", 6.4, 8.0],
  ["spec", 8.9, 9.4],
  ["wide", 10.6, 12.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "spec", 0.5, 1.2, "ez"],
  ["spec", "tl", 2.8, 3.7, "ez"],
  ["tl", "tr", 4.2, 5.2, "ez"],
  ["tr", "wide", 5.5, 6.4, "ez"],
  ["wide", "spec", 8.0, 8.9, "ez"],
  ["spec", "wide", 9.4, 10.6, "ez"],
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
const DRIFT = { ax: 20, fx: 3, px: 0.6, ay: 14, fy: 4, py: 1.9, az: 0.04, fz: 3, pz: 2.6 };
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
  [1.5, 2],
  [3.5, 3],
  [6.5, 4],
  [9.5, 1],
]; // [time, caption id]; the last one returns to the first caption
const GHOST = [3.8, 9.0]; // the periodic repeat of the window (ghost copies and the red jump) is on screen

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
  // the captions tell the truth about what is on screen
  const sw = Object.fromEntries(SWAPS.map(([t, g]) => [g, t]));
  // caption 2 (between bins the line smears): the sweep passes a half-integer c inside its stretch, where the far leak is large
  let peak2 = -300;
  for (let t = sw[2] + 0.4; t < sw[3]; t += 0.05) peak2 = Math.max(peak2, farLeak(cOf(t), bOf(t)));
  if (!(peak2 > -22)) fail("caption 2 never shows a real smear: " + peak2);
  // caption 3 (the ends do not meet): the repeat is on screen, beta is still 0 and the jump reaches 2 inside the stretch
  if (!(GHOST[0] >= sw[3] + 0.2 - 1e-9)) fail("the repeat must start after caption 3");
  let jm = 0;
  for (let t = sw[3] + 0.4; t < sw[4]; t += 0.05) {
    if (!(bOf(t) === 0)) fail("caption 3: beta must be 0 at " + t);
    jm = Math.max(jm, jumpOf(cOf(t), 0));
  }
  if (!(jm > 1.9)) fail("caption 3: the jump never gets large: " + jm);
  // caption 4 (the taper): beta rises to 1 and the jump goes to 0 under it; the far leak falls
  if (!(BM[0][0] >= sw[4] + 0.4 - 1e-9 && BM[0][1] <= sw[1]))
    fail("the taper must sit under caption 4");
  for (let t = BM[0][1]; t < sw[1]; t += 0.05)
    if (!(bOf(t) === 1 && jumpOf(cOf(t), 1) < 1e-9)) fail("caption 4: fully tapered at " + t);
  // the return (c and beta back) happens under caption 1, which is neutral (true for any c and beta)
  if (!(BM[1][0] >= sw[1])) fail("the reset must happen under caption 1");
  if (!(GHOST[1] <= sw[1])) fail("the repeat must go before the reset");
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame, zoom <= 1.15); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; leak, jump and taper each under the caption that names them",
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
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{SPECTRAL LEAKAGE}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("WHY ONE TONE SMEARS ACROSS BINS")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.06)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("CYCLES ") + "c", C.white),
  lab("lSg", 540, 1138, 290, 24, it("JUMP AT THE JOIN"), C.white),
  lab("lMg", 840, 1138, 290, 24, it("FAR LEAK (DB)"), C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the four stages (the first is on screen in the first frame)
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
    c: [it("WHY DOES ONE PURE TONE SMEAR?"), C.red, 38],
    f: ["X_k=\\sum_{n=0}^{N-1}x_n\\,w_n\\,e^{-j2\\pi kn/N}", 50],
    b: [it("ONE PURE TONE, 32 SAMPLES"), it("WATCH ITS SINGLE LINE BREAK APART")],
  },
  2: {
    c: [it("BETWEEN TWO BINS THE LINE SMEARS"), C.blue, 36],
    f: ["x_n=\\cos\\dfrac{2\\pi c\\,n}{N},\\ \\ 4\\le c\\le 5", 48],
    b: [it("THE LINE SLIDES FROM BIN 4 TO BIN 5"), it("IN BETWEEN IT SPILLS INTO EVERY BIN")],
  },
  3: {
    c: [it("THE ENDS OF THE WINDOW MISS EACH OTHER"), C.purple, 36],
    f: ["x_N-x_0=\\cos 2\\pi c-1", 52],
    b: [it("THE WINDOW REPEATS END TO END"), it("THE JUMP AT THE JOIN IS THE LEAK")],
  },
  4: {
    c: [it("TAPER THE ENDS WITH A HANN WINDOW"), C.red, 36],
    f: ["w_n=\\tfrac{1}{2}\\left(1-\\cos\\dfrac{2\\pi n}{N}\\right)", 46],
    b: [it("A TAPER BRINGS BOTH ENDS TO ZERO"), it("THE JUMP VANISHES, THE LEAKS FALL")],
  },
};
const GS = [1, 2, 3, 4];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const banner = `<div id="banner" class="glass" style="left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px"><i class="tint" style="background:rgba(255,0,68,.10)"></i><i class="sp"></i><i class="sh"></i>${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}
// the notes of the sound, each tied to something visible: the line reaching c = 4.25 and 4.5 (and the way back), the camera reaching each end of the
// window (the jump), and the taper at half way
const NOTES = Array.from({ length: 11 }, (_, i) => [i + 1, (i + 1) % 2 === 0 ? 1 : 3]); // one soft note per whole or half cycle of the slide
{
  const bells = CUES.map((c) => c[0]);
  for (const [te] of NOTES) {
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
${lcss(W, H)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{border-radius:30px;border:2px solid rgba(255,0,68,.5);-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.84),rgba(255,255,255,.56) 52%,rgba(255,255,255,.72))}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#14213D;white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(20,33,61,.84);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, N, NK, CPER, BM, GHOST, POSES, HOLDS, MOVES, DRIFT, SWAPS, CUES, PA, PB, FLOOR };
const ORB2 = [["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"]].map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Spectral Leakage</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
<div id="orbs" data-layout-ignore>${ORBS(W, H).split("\n").map((l, i) => l.replace('class="orb"', `class="orb" id="o${i + 1}"`)).join("\n")}
${ORB2}</div>
${header}
${lglass("", PA[0], PA[1], PA[2], PA[3], 40)}
${lglass("", PB[0], PB[1], PB[2], PB[3], 36, "chip")}
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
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
