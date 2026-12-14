// THREE PULSES, ONE LAW: TIME VS FREQUENCY (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// Three pulses of width tau, all with x(0) = 1, and their Fourier transforms (X(0) = tau for all of them):
//   rectangle   x = 1 for |t| < tau/2           X(f) = tau sinc(tau f)
//   triangle    x = 1 - |t|/tau for |t| < tau   X(f) = tau sinc(tau f)^2          (the rectangle convolved with itself, over tau: the spectrum is squared)
//   gaussian    x = exp(-pi t^2 / tau^2)        X(f) = tau exp(-pi tau^2 f^2)
// One width knob tau(t) breathes three times in the loop (ln tau is a sum of two sines, periodic by construction): all three pulses squeeze and stretch together
// and each spectrum spreads and shrinks the opposite way. The build asserts the transforms against numerical integration, the nulls, the area under every
// spectrum (x(0) = 1) and the energy (Parseval), the side-lobe levels (-13.3 dB for the rectangle, -26.5 dB for the triangle, none for the gaussian), the
// triangle as a convolution, the scaling law X_(a tau)(f) = a X_tau(a f), and the camera (never still).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

import { glass as lglass, css as lcss, ORBS } from "../_liquid/lib.mjs";
const C = { red: "#FF0044", blue: "#0072DC", purple: "#B026FF", white: "#14213D" }; // blue = the reading blue on pale glass, white = the ink of the light style
const W = 1080,
  H = 1920,
  DUR = 18.0;
const SPS = 720;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1

// ------------------------------------------------------------------ the width knob: ln tau = a + b sin(3 w t + phi) + c sin(6 w t + psi), w = 2 pi / DUR: three breaths in the loop
const TP = { a: -0.28, b: 0.85, c: 0.1, n: 3, phi: Math.PI - 0.45, psi: 0.5 };
const tauOf = (t) =>
  Math.exp(
    TP.a +
      TP.b * Math.sin((TAU2 * TP.n * t) / DUR + TP.phi) +
      TP.c * Math.sin((TAU2 * 2 * TP.n * t) / DUR + TP.psi),
  );

// ------------------------------------------------------------------ the three pulses and their transforms (closed form), and numerical integration
const SHAPES = ["rect", "tri", "gauss"];
const sinc = (x) => (Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const xt = (shape, tau, t) =>
  shape === "rect"
    ? Math.abs(t) < tau / 2
      ? 1
      : 0
    : shape === "tri"
      ? Math.max(0, 1 - Math.abs(t) / tau)
      : Math.exp((-Math.PI * t * t) / (tau * tau));
const Xf = (shape, tau, f) =>
  shape === "rect"
    ? tau * sinc(tau * f)
    : shape === "tri"
      ? tau * sinc(tau * f) * sinc(tau * f)
      : tau * Math.exp(-Math.PI * tau * tau * f * f);
const support = (shape, tau) => (shape === "rect" ? tau / 2 : shape === "tri" ? tau : 6 * tau);
const Xnum = (shape, tau, f, part = "re", n = 6000) => {
  // the integral of x(t) e^(-j 2 pi f t) dt over the support (midpoint rule)
  const h = support(shape, tau);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const t = -h + ((i + 0.5) * 2 * h) / n;
    const a = TAU2 * f * t;
    s += xt(shape, tau, t) * (part === "re" ? Math.cos(a) : Math.sin(a));
  }
  return (s * 2 * h) / n;
};

// ------------------------------------------------------------------ the camera: five poses, never still
const POSES = {
  wide: [540, 700, 1.0], // [centre x, centre y (canvas px), zoom]: three rows, pulse on the left and spectrum on the right, all in view
  times: [350, 700, 1.3], // the three pulses
  spectra: [740, 700, 1.3], // the three spectra
  top: [540, 480, 1.12], // rectangle and triangle
  bottom: [540, 900, 1.12], // triangle and gaussian
};
const HOLDS = [
  ["wide", 0, 1.2],
  ["times", 2.2, 4.0],
  ["spectra", 5.2, 8.0],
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
  ["wide", "times", 1.2, 2.2, "ez"],
  ["times", "spectra", 4.0, 5.2, "ezE"],
  ["spectra", "top", 8.0, 9.2, "ez"],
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
  [3.5, 2],
  [7.25, 3],
  [11.0, 4],
  [14.25, 5],
  [16.5, 1],
]; // [time, caption id]; the last one returns to the first caption

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 5;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  // 1. the transforms: closed form against numerical integration (real part; the imaginary part vanishes: even pulses)
  for (const sh of SHAPES)
    for (let q = 0; q < 80; q++) {
      const tau = 0.25 + rnd() * 1.75,
        f = (rnd() - 0.5) * 8;
      near(
        Xf(sh, tau, f),
        Xnum(sh, tau, f),
        1e-5,
        `${sh}: X(f) against the integral at tau = ${tau}, f = ${f}`,
      );
      near(Xnum(sh, tau, f, "im"), 0, 1e-9, `${sh}: the imaginary part vanishes`);
    }
  // 2. peak X(0) = tau and nothing higher, nulls at k/tau (rectangle, triangle), the main lobe positive, no lobes for the gaussian
  for (let q = 0; q < 60; q++) {
    const tau = 0.25 + rnd() * 1.75;
    for (const sh of SHAPES) {
      near(Xf(sh, tau, 0), tau, 1e-12, `${sh}: X(0) = tau`);
      for (let i = 1; i < 800; i++)
        if (!(Math.abs(Xf(sh, tau, (i * 5) / 800)) <= tau + 1e-12)) fail(`${sh}: the peak is X(0)`);
    }
    for (let k = 1; k <= 6; k++)
      for (const sh of ["rect", "tri"])
        near(Xf(sh, tau, k / tau), 0, 1e-12, `${sh}: null at ${k}/tau`);
    let prev = Xf("gauss", tau, 0);
    for (let i = 1; i < 500; i++) {
      const v = Xf("gauss", tau, (i * 6) / 500 / tau);
      if (!(v < prev && v > 0))
        fail("the gaussian spectrum must fall monotonically and stay positive");
      prev = v;
    }
    near(tau * (1 / tau), 1, 1e-12, "width times first null is 1");
  }
  // 3. the area under every spectrum is x(0) = 1 and the energy is the energy of the pulse (Parseval), by integration over a wide band
  const energy = {
    rect: (tau) => tau,
    tri: (tau) => (2 * tau) / 3,
    gauss: (tau) => tau / Math.SQRT2,
  };
  for (const tau of [0.3, 1.0, 1.9])
    for (const sh of SHAPES) {
      const F = sh === "rect" ? 3000 : sh === "tri" ? 400 : 12 / tau;
      const h = sh === "gauss" ? 0.002 : 0.004;
      let area = 0,
        en = 0;
      for (let f = -F + h / 2; f < F; f += h) {
        const x = Xf(sh, tau, f);
        area += x * h;
        en += x * x * h;
      }
      near(area, 1, 2e-3, `${sh}: the area under X(f) is 1, tau = ${tau}`);
      near(en, energy[sh](tau), 1e-3, `${sh}: Parseval, tau = ${tau}`);
    }
  // 4. the side lobes: the first side lobe of the rectangle is -13.3 dB, of the triangle -26.5 dB (the square), the gaussian has none
  for (const tau of [0.4, 1.0, 1.7]) {
    const lobe = (sh) => {
      let m = 0;
      for (let i = 0; i <= 2000; i++) m = Math.max(m, Math.abs(Xf(sh, tau, (1 + i / 2000) / tau)));
      return 20 * Math.log10(m / tau);
    };
    near(lobe("rect"), -13.26, 5e-3, "the first side lobe of the rectangle is -13.3 dB");
    near(lobe("tri"), -26.52, 5e-3, "the first side lobe of the triangle is -26.5 dB");
  }
  // 5. the triangle is the rectangle convolved with itself over tau, and its spectrum is the rectangle's squared over tau
  for (let q = 0; q < 60; q++) {
    const tau = 0.3 + rnd() * 1.6,
      t = (rnd() - 0.5) * 2.4 * tau,
      f = (rnd() - 0.5) * 8;
    let conv = 0;
    const n = 6000;
    for (let i = 0; i < n; i++) {
      const s = -tau / 2 + ((i + 0.5) * tau) / n;
      conv += xt("rect", tau, s) * xt("rect", tau, t - s);
    }
    near((conv * tau) / n / tau, xt("tri", tau, t), 2e-3, "the triangle is (1/tau) rect * rect");
    near(
      Xf("tri", tau, f),
      (Xf("rect", tau, f) * Xf("rect", tau, f)) / tau,
      1e-12,
      "X_tri = X_rect^2 / tau",
    );
  }
  // 6. the scaling law, for every shape
  for (const sh of SHAPES)
    for (let q = 0; q < 100; q++) {
      const tau = 0.3 + rnd() * 1.5,
        a = 0.4 + rnd() * 1.6,
        f = (rnd() - 0.5) * 8;
      near(Xf(sh, a * tau, f), a * Xf(sh, tau, a * f), 1e-12, `${sh}: X_(a tau)(f) = a X_tau(a f)`);
    }
  // 7. the width knob: periodic by construction (three whole breaths), same slope at both ends, range, speed, and the pictures fit their panels
  near(tauOf(0), tauOf(DUR), 1e-12, "tau closes");
  const eps = 1e-6;
  near(
    (tauOf(eps) - tauOf(0)) / eps,
    (tauOf(DUR) - tauOf(DUR - eps)) / eps,
    1e-3,
    "tau has the same slope at both ends",
  );
  let tmin = 1e9,
    tmax = 0,
    rmax = 0;
  for (let i = 0; i <= DUR * 60; i++) {
    const v = tauOf(i / 60);
    tmin = Math.min(tmin, v);
    tmax = Math.max(tmax, v);
    rmax = Math.max(rmax, Math.abs(Math.log(tauOf((i + 1) / 60) / v)) * 60);
  }
  if (!(tmin > 0.27 && tmax < 1.95)) fail(`tau leaves its range: ${tmin} .. ${tmax}`);
  if (!(tmax / tmin > 5)) fail("the width does not breathe enough: " + tmax / tmin);
  if (!(rmax > 0.8 && rmax < 2)) fail("the speed of ln tau is off: " + rmax);
  // 8. the camera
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
  // 9. the caption schedule
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 4 - Math.round(sw * 4)) > 1e-9) fail("swap off the 0.25 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: rectangle, triangle and gaussian transforms equal the integrals (240 cases); nulls at k/tau, peak tau, gaussian monotone; area under every spectrum = 1 = x(0) and Parseval energies (tau 0.3, 1, 1.9); side lobes -13.3 dB (rectangle) and -26.5 dB (triangle); triangle = rect * rect / tau and X_tri = X_rect^2 / tau; scaling X_(a tau)(f) = a X_tau(a f) (300 cases); tau in " +
      tmin.toFixed(2) +
      " .. " +
      tmax.toFixed(2) +
      " s, three breaths, speed of ln tau up to " +
      rmax.toFixed(2) +
      " per s, closes with value and slope; the camera closes, flat holds, never slower than " +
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
const TIME = { x0: 170, w: 330, per: 82.5, sc: 105 }; // the pulse, t in -2 .. 2 s (82.5 px a second), height 1 = 105 px
const FREQ = { x0: 560, w: 370, per: 46.25, sc: 58 }; // the spectrum, f in -4 .. 4 Hz (46.25 px a hertz), X = 1 is 58 px
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THREE PULSES, ONE LAW}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("WIDTH IN TIME VS WIDTH IN FREQUENCY")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.06)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("PULSE WIDTH ") + "\\tau", C.white),
  lab("lSg", 540, 1138, 290, 24, it("FIRST NULL ") + "1/\\tau", C.white),
  lab("lMg", 840, 1138, 290, 24, it("AREA UNDER EACH ") + "X(f)", C.white),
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
    c: [it("THREE PULSES, THREE SPECTRA"), C.red, 40],
    f: ["X(f)=\\int x(t)\\,e^{-j2\\pi ft}\\,dt", 50],
    b: [it("RECTANGLE, TRIANGLE, GAUSSIAN"), it("ONE WIDTH KNOB FOR ALL THREE")],
  },
  2: {
    c: [it("NARROW IN TIME, WIDE IN FREQUENCY"), C.blue, 40],
    f: ["\\tau\\downarrow\\ \\Rightarrow\\ \\tfrac{1}{\\tau}\\uparrow", 52],
    b: [it("A SHORT PULSE NEEDS BANDWIDTH"), it("ALL THREE SPREAD TOGETHER")],
  },
  3: {
    c: [it("SMOOTHER PULSE, LOWER SIDE LOBES"), C.purple, 40],
    f: ["X_{tri}=\\tfrac{X_{rect}^{2}}{\\tau}", 52],
    b: [it("THE TRIANGLE IS RECT CONVOLVED WITH RECT"), it("SO ITS SPECTRUM IS SQUARED")],
  },
  4: {
    c: [it("THE AREA UNDER EACH SPECTRUM IS 1"), C.red, 40],
    f: ["\\int X(f)\\,df=x(0)=1", 50],
    b: [it("THE PEAK OF EVERY PULSE IS 1"), it("SO EVERY SPECTRUM HAS AREA 1")],
  },
  5: {
    c: [it("WIDTH TIMES BANDWIDTH IS CONSTANT"), C.blue, 40],
    f: ["\\tau\\cdot\\tfrac{1}{\\tau}=1", 54],
    b: [it("SQUEEZE ONE SIDE AND THE OTHER WIDENS"), it("YOU CANNOT SQUEEZE BOTH")],
  },
};
const GS = [1, 2, 3, 4, 5];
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

// ------------------------------------------------------------------ the music-box notes: when the width crosses 0.5 s (low note) and 1.4 s (high note)
const EDGES = [];
{
  const N = Math.round(DUR * SPS);
  const all = [];
  for (const kc of [0.5, 1.4]) {
    let prev = null;
    for (let i = 0; i <= N; i++) {
      const v = tauOf(i / SPS) - kc;
      if (prev !== null && prev * v < 0) {
        const r = prev / (prev - v);
        all.push([(i - 1 + r) / SPS, kc === 1.4 ? 1 : 0]);
      }
      prev = v;
    }
  }
  const bells = CUES.map((c) => c[0]);
  for (const [te, k] of all.sort((a, b) => a[0] - b[0])) {
    if (te < 0.25 || te > DUR - 0.25) continue;
    if (bells.some((b) => Math.abs(b - te) < 0.25)) continue;
    EDGES.push([Math.round(te * 1000) / 1000, k]);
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
console.log("music-box notes at the width crossings: " + EDGES.length);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, TP, EDGES, swaps: SWAPS, cues: CUES }),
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

const ORB2 = [["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"]].map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, TP, ROW, TIME, FREQ, POSES, HOLDS, MOVES, DRIFT, SWAPS, CUES, PA, PB };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Three Pulses (light)</title>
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
