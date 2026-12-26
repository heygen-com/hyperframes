// ROOT LOCUS: ONE GAIN KNOB DECIDES STABLE OR UNSTABLE (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// The loop L(s) = K / (s (s+1) (s+2)) is closed with unity feedback, so the poles are the roots of Q(s) = s^3 + 3 s^2 + 2 s + K. The gain K(t) goes
// up and back down once (smooth eases with holds): the three poles trace the root locus on the s-plane, two of them break away from the real axis,
// reach the imaginary axis at K = 6 (s = +-j sqrt 2) and cross into the right half plane. Under the s-plane the step response of the CLOSED loop,
// y(tau; K) = 1 + sum r_i e^(p_i tau) with the residues r_i = K / (p_i Q'(p_i)), changes with the same knob: smooth, ringing, never settling,
// blowing up. The camera moves between four poses by sine and exponential eases and never stands still. The build asserts the maths (the roots
// against Vieta, Routh's K < 6, and the step response against an independent RK4 integration of the differential equation).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 18.0;
const SPS = 720;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const KC = 6; // the critical gain: s^3 + 3 s^2 + 2 s + K has a pair on the imaginary axis at K = 6
const KBREAK = 0.3849; // the breakaway gain (K = 2 / (3 sqrt 3))

// ------------------------------------------------------------------ the gain knob: the film OPENS on the critical gain K = 6 (a steady oscillation), goes up to 10 (it blows up), down to low (calm), up to 2.5 (rings) and back to 6
const KA = 0.25,
  KB = 2.5,
  KD = 10;
const KSEG = [
  [1.2, 3.2, KC, KD],
  [4.4, 7.2, KD, KA],
  [8.6, 10.6, KA, KB],
  [12.0, 16.6, KB, KC],
]; // [t0, t1, from, to]: a sine ease inside each, a hold between; before the first the knob rests at its 'from' (K = 6), after the last at K = 6 again: the loop closes on a hold
const Kof = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  let level = KSEG[0][2];
  for (const [t0, t1, a, b] of KSEG) {
    if (x >= t1) level = b;
    else if (x > t0) return a + (b - a) * ez((x - t0) / (t1 - t0));
  }
  return level;
};

// ------------------------------------------------------------------ the maths: the roots, the step response and an independent integration
const cm = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cdv = (a, b) => {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
};
const Qf = (s, K) => {
  const s2 = cm(s, s),
    s3 = cm(s2, s);
  return [s3[0] + 3 * s2[0] + 2 * s[0] + K, s3[1] + 3 * s2[1] + 2 * s[1]];
};
const Qd = (s) => {
  const s2 = cm(s, s);
  return [3 * s2[0] + 6 * s[0] + 2, 3 * s2[1] + 6 * s[1]];
};
const rootsK = (K) => {
  // Durand-Kerner from fixed starting points: deterministic
  const z0 = [0.4, 0.9];
  const z1 = cm(z0, z0);
  let p = [z0, z1, cm(z1, z0)];
  for (let it = 0; it < 200; it++)
    for (let i = 0; i < 3; i++) {
      let d = [1, 0];
      for (let j = 0; j < 3; j++) if (j !== i) d = cm(d, [p[i][0] - p[j][0], p[i][1] - p[j][1]]);
      const q = cdv(Qf(p[i], K), d);
      p[i] = [p[i][0] - q[0], p[i][1] - q[1]];
    }
  return p;
};
const yStep = (K, tau) => {
  // unit step into the closed loop K / Q(s): y = 1 + sum r_i e^(p_i tau), r_i = K / (p_i Q'(p_i))
  let y = 1;
  for (const p of rootsK(K)) {
    const r = cdv([K, 0], cm(p, Qd(p)));
    const e = Math.exp(p[0] * tau);
    y += r[0] * e * Math.cos(p[1] * tau) - r[1] * e * Math.sin(p[1] * tau);
  }
  return y;
};
const yRK4 = (K, T, h = 1e-3) => {
  // y''' + 3 y'' + 2 y' + K y = K, from rest, classical RK4
  let u = [0, 0, 0];
  const f = (v) => [v[1], v[2], K - K * v[0] - 2 * v[1] - 3 * v[2]];
  for (let n = 0; n < Math.round(T / h); n++) {
    const k1 = f(u);
    const k2 = f(u.map((v, i) => v + (h / 2) * k1[i]));
    const k3 = f(u.map((v, i) => v + (h / 2) * k2[i]));
    const k4 = f(u.map((v, i) => v + h * k3[i]));
    u = u.map((v, i) => v + (h / 6) * (k1[i] + 2 * k2[i] + 2 * k3[i] + k4[i]));
  }
  return u[0];
};
const sigmaMax = (K) => Math.max(...rootsK(K).map((p) => p[0]));

// ------------------------------------------------------------------ the camera: four poses, never still
const POSES = {
  wide: [540, 627, 1.15], // [centre x, centre y (canvas px), zoom]: the s-plane above, the step response below; the top edge (y = 297) keeps the pole pair of K = 10 (omega = 1.6, y = 348) in view
  wideB: [600, 640, 1.12],
  splane: [560, 600, 1.25],
  step: [540, 690, 1.2], // the step response
};
const HOLDS = [
  ["wide", 0, 1.0],
  ["wideB", 2.4, 5.8],
  ["splane", 7.0, 8.6],
  ["step", 9.8, 11.4],
  ["splane", 12.6, 14.2],
  ["wide", 15.4, 18.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "wideB", 1.0, 2.4, "ez"],
  ["wideB", "splane", 5.8, 7.0, "ezE"],
  ["splane", "step", 8.6, 9.8, "ez"],
  ["step", "splane", 11.4, 12.6, "ezE"],
  ["splane", "wide", 14.2, 15.4, "ez"],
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
const DRIFT = { ax: 26, fx: 2, px: 0.6, ay: 18, fy: 3, py: 1.9, az: 0.04, fz: 2, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages of the captions (by time)
const INIT = 3; // the caption on screen in the first frame: K = 6
const SWAPS = [
  [1.6, 4],
  [5.5, 5],
  [7.6, 1],
  [8.8, 2],
  [16.3, 3],
]; // [time, caption id]: 4 once K > 6 (the poles cross), 5 as K falls below 6, 1 at the low gain, 2 once the poles leave the real axis, 3 once K = 6 again (the loop is home)

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 5;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  // 1. the roots: they satisfy Q = 0, Vieta (sum -3, pairwise sum 2, product -K) and the conjugate symmetry, at random gains
  for (let q = 0; q < 200; q++) {
    const K = rnd() * KD;
    const p = rootsK(K);
    for (const r of p) {
      const e = Qf(r, K);
      if (Math.hypot(e[0], e[1]) > 1e-9) fail("a root does not satisfy Q = 0 at K = " + K);
    }
    near(p[0][0] + p[1][0] + p[2][0], -3, 1e-9, "the sum of the poles is -3 at K = " + K);
    const pp = [cm(p[0], p[1]), cm(p[0], p[2]), cm(p[1], p[2])];
    near(pp[0][0] + pp[1][0] + pp[2][0], 2, 1e-9, "the pairwise sum is 2 at K = " + K);
    const pr = cm(cm(p[0], p[1]), p[2]);
    near(pr[0], -K, 1e-9, "the product of the poles is -K at K = " + K);
    near(pr[1], 0, 1e-9, "the product of the poles is real at K = " + K);
  }
  // 2. Routh: stable exactly when K < 6 (the rightmost pole is left of the imaginary axis), at random gains away from the edge
  for (let q = 0; q < 200; q++) {
    const K = rnd() * KD;
    if (Math.abs(K - KC) < 0.02) continue;
    const s = sigmaMax(K);
    if (s < 0 !== K < KC) fail(`Routh: K = ${K}, rightmost pole at ${s}`);
  }
  const p6 = rootsK(KC).sort((a, b) => b[1] - a[1]);
  near(p6[0][0], 0, 1e-9, "at K = 6 the pair is on the imaginary axis");
  near(p6[0][1], Math.SQRT2, 1e-9, "at K = 6 the pair is at +j sqrt 2");
  near(p6[2][1] + p6[0][1], 0, 1e-9, "the conjugate");
  near(p6[1][0], -3, 1e-9, "at K = 6 the third pole is at -3");
  const pb = rootsK(KBREAK);
  near(
    Math.abs(pb.sort((a, b) => a[1] - b[1])[1][1]),
    0,
    0.02,
    "the breakaway: a double pole on the real axis at K = 0.385",
  );
  // 3. the step response: partial fractions against an independent RK4 integration, and the start (y = y' = y'' = 0) and the final value
  for (const K of [KA, 1.0, KB, KC, 8, KD])
    for (const T of [1.7, 5.3, 12])
      near(yStep(K, T), yRK4(K, T), 2e-6, `step response K = ${K}, tau = ${T}`);
  for (const K of [KA, KB, 4]) {
    near(yStep(K, 0), 0, 1e-12, "y(0) = 0");
    near(yStep(K, 150), 1, 1e-6, "the stable loops settle at 1 (K = " + K + ")");
  }
  // 4. what the film says about each stage
  let maxA = 0;
  for (let i = 0; i <= 1200; i++) maxA = Math.max(maxA, yStep(KA, i / 100));
  if (!(maxA < 1 + 1e-9)) fail("low gain: the step response must not overshoot, max " + maxA);
  let maxB = 0;
  for (let i = 0; i <= 1200; i++) maxB = Math.max(maxB, yStep(KB, i / 100));
  if (!(maxB > 1.3)) fail("K = 2.5 must ring (overshoot above 1.3): max " + maxB);
  const amp = (K, a, b) => {
    let m = 0;
    for (let i = Math.round(a * 200); i <= Math.round(b * 200); i++)
      m = Math.max(m, Math.abs(yStep(K, i / 200) - 1));
    return m;
  };
  near(amp(KC, 2, 5), amp(KC, 8, 11), 5e-3, "at K = 6 the oscillation neither grows nor decays");
  if (!(amp(KD, 8, 11.9) > 1.5 * amp(KD, 1, 4))) fail("at K = 10 the oscillation must grow");
  // 5. the knob: closes with value and slope, holds are flat, the regime at every caption instant
  near(Kof(0), Kof(DUR), 1e-12, "K closes");
  const eps = 1e-6;
  near(
    (Kof(eps) - Kof(0)) / eps,
    (Kof(DUR) - Kof(DUR - eps)) / eps,
    1e-3,
    "K has the same slope at both ends",
  );
  const regime = {
    1: (K) => K < KBREAK,
    2: (K) => K > KBREAK && K < KC - 0.5,
    3: (K) => Math.abs(K - KC) < 1e-9,
    4: (K) => K > KC + 1,
    5: (K) => K < KC - 0.5,
  };
  for (const [t, g] of SWAPS)
    if (!regime[g](Kof(t + 0.4)))
      fail(`caption ${g} (settled, ${t + 0.4} s) does not match K = ${Kof(t + 0.4)}`);
  for (let t = 0; t < DUR; t += 0.05) {
    const g = SWAPS.reduce((k, [ts, gg]) => (t >= ts + 0.4 ? gg : k), INIT);
    // the caption in force (settled) must be right for K, except the stages the film keeps (K between the stages): only check the settled hold levels
    if (SWAPS.some(([ts]) => t >= ts && t <= ts + 0.5)) continue; // inside a crossfade
    const K = Kof(t);
    if (g === 3 && !(K >= KC - 1e-6 && K <= KC + 1.2))
      fail(`caption 3 on screen at ${t} s with K = ${K}`);
    if (g === 4 && !(K > KC)) fail(`caption 4 on screen at ${t} s with K = ${K}`);
    if (g === 5 && !(K < KC)) fail(`caption 5 on screen at ${t} s with K = ${K}`);
    if (g === 2 && !(K > KBREAK && K < KC + 1e-6))
      fail(`caption 2 on screen at ${t} s with K = ${K}`);
    if (g === 1 && !(K < KBREAK + 1e-6)) fail(`caption 1 on screen at ${t} s with K = ${K}`);
  }
  // 6. the camera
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
  // 7. the caption schedule
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][1] !== INIT) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: the poles are the roots of s^3+3s^2+2s+K (Vieta: sum -3, pairwise 2, product -K; 200 gains); Routh: stable iff K < 6 (200 gains), at K = 6 the pair is +-j sqrt 2 and the third pole -3; the step response by partial fractions equals an RK4 integration of the ODE to 2e-6 (18 cases); low gain no overshoot, K = 2.5 overshoot " +
      maxB.toFixed(2) +
      ", K = 6 constant amplitude, K = 10 growing; the knob closes (value and slope), the caption in force matches K at every instant; the camera closes, flat holds, never slower than " +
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
const SPL = { x0: 680, y0: 500, sc: 95 }; // the s-plane: sigma = 0 at x0, omega = 0 at y0, 120 px a unit
const PLOT = { x0: 130, w: 820, y0: 889, sc: 62, T: 12, top: 715, h: 224 }; // the step response (tau in 0..12)
const BN = { x: 130, y: 1450, w: 820, h: 96 };

(function assertView() {
  // both complex poles (and the real one) stay inside the camera window at every instant, and so does the whole step plot while K > 6
  const fail = (m) => {
    throw new Error(m);
  };
  const m = 30;
  let tight = 1e9;
  for (let t = 0; t < DUR; t += 0.05) {
    const c = cam(t),
      K = Kof(t);
    const scr = (x, y) => [
      (x - c[0]) * c[2] + PA[0] + PA[2] / 2,
      (y - c[1]) * c[2] + PA[1] + PA[3] / 2,
    ];
    for (const p of rootsK(K)) {
      const [X, Y] = scr(SPL.x0 + SPL.sc * p[0], SPL.y0 - SPL.sc * p[1]);
      const d = Math.min(X - PA[0], PA[0] + PA[2] - X, Y - PA[1], PA[1] + PA[3] - Y);
      tight = Math.min(tight, d);
      if (d < m)
        fail(
          `a pole leaves the camera window at ${t.toFixed(2)} s (K = ${K.toFixed(2)}, margin ${d.toFixed(0)} px)`,
        );
    }
    if (K > KC) {
      const [, Yt] = scr(0, PLOT.top);
      const [, Yb] = scr(0, PLOT.top + PLOT.h);
      if (Yt < PA[1] + 5 || Yb > PA[1] + PA[3] - 5)
        fail(`the step plot is cut at ${t.toFixed(2)} s with K = ${K.toFixed(2)}`);
    }
  }
  // the growth: at K = 10 the oscillation of the step response follows the envelope 1 +- 2|r| e^(sigma tau) of the complex pair
  const p = rootsK(KD).filter((q) => q[1] > 0)[0];
  const r = cdv([KD, 0], cm(p, Qd(p)));
  const env = (tau) => 2 * Math.hypot(r[0], r[1]) * Math.exp(p[0] * tau);
  if (!(p[0] > 0)) fail("at K = 10 the complex pair is in the right half plane");
  for (let tau = 6; tau <= 12; tau += 0.01) {
    const d = Math.abs(yStep(KD, tau) - 1);
    if (d > env(tau) * 1.0001 + 4 * Math.exp(-3 * tau))
      fail("the step response leaves its envelope at tau = " + tau);
  }
  let peak = 0;
  for (let tau = 11; tau <= 12; tau += 0.01) peak = Math.max(peak, Math.abs(yStep(KD, tau) - 1));
  if (!(peak > 0.9 * env(12) * Math.exp(-p[0])))
    fail("the envelope does not touch the oscillation");
  console.log(
    `view ok: every pole stays at least ${tight.toFixed(0)} px inside the camera window (K up to ${KD}); the growth at K = 10 follows the envelope 1 +- ${(2 * Math.hypot(r[0], r[1])).toFixed(3)} e^(${p[0].toFixed(3)} t) (pair at ${p[0].toFixed(3)} +- ${p[1].toFixed(3)}j)`,
  );
})();

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{ONE KNOB, STABLE OR NOT}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THE ROOT LOCUS AND THE STEP RESPONSE")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("GAIN ") + "K", C.white),
  lab("lSg", 540, 1138, 290, 24, it("RIGHTMOST POLE ") + "\\sigma", C.white),
  lab("lMg", 840, 1138, 290, 24, it("GAIN MARGIN ") + "6/K", C.white),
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
    c: [it("LOW GAIN: STABLE AND SMOOTH"), C.red, 40],
    f: ["L(s)=\\tfrac{K}{s(s+1)(s+2)}", 46],
    b: [it("THREE POLES SIT ON THE REAL AXIS"), it("NO OVERSHOOT IN THE STEP")],
  },
  2: {
    c: [it("MORE GAIN: IT STARTS TO RING"), C.blue, 40],
    f: ["s^3+3s^2+2s+K=0", 50],
    b: [it("TWO POLES LEAVE THE REAL AXIS"), it("THE STEP OVERSHOOTS AND WOBBLES")],
  },
  3: {
    c: [it("K=6: IT NEVER SETTLES"), C.purple, 40],
    f: ["K_c=6,\\ s=\\pm j\\sqrt{2}", 50],
    b: [it("THE POLES TOUCH THE IMAGINARY AXIS"), it("A STEADY OSCILLATION, NO DECAY")],
  },
  4: {
    c: [it("TOO MUCH GAIN: IT BLOWS UP"), C.red, 40],
    f: ["\\sigma>0", 56],
    b: [it("THE POLES CROSS INTO THE RIGHT HALF"), it("THE OSCILLATION KEEPS GROWING")],
  },
  5: {
    c: [it("TURN IT DOWN: IT CALMS AGAIN"), C.blue, 40],
    f: ["K<6\\ \\Rightarrow\\ \\sigma<0", 50],
    b: [it("THE POLES COME BACK TO THE LEFT"), it("ONE KNOB DECIDES STABLE OR NOT")],
  },
};
const GS = [1, 2, 3, 4, 5];
const counters = GS.map((g) =>
  mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== INIT),
).join("");
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== INIT)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === INIT ? 1 : 0)).join(
  "\n",
);
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}

// ------------------------------------------------------------------ the music-box notes: when the gain crosses the breakaway value (poles leave / rejoin the real axis) and K = 6
const EDGES = [];
{
  const N = Math.round(DUR * SPS);
  const all = [];
  for (const kc of [KBREAK, KC]) {
    let prev = null;
    for (let i = 0; i <= N; i++) {
      const s = Kof(i / SPS) - kc;
      if (prev !== null && prev * s < 0) {
        const r = prev / (prev - s);
        all.push([(i - 1 + r) / SPS, kc === KC ? 1 : 0]);
      }
      prev = s;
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
console.log("music-box notes at the gain crossings: " + EDGES.length);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ init: INIT, dur: DUR, KA, KSEG, KBREAK, KC, EDGES, swaps: SWAPS, cues: CUES }),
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
  INIT,
  DUR,
  KA,
  KSEG,
  KC,
  KD,
  SPL,
  PLOT,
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
<title>Root Locus</title>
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
