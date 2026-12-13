// BODE: GAIN AND PHASE MARGIN, "LIQUID GLASS" EDITION (18.0 s, a seamless loop). Same maths, same numbers, same knob as reels/bode-margin;
// new look: pastel light ground, frosted Liquid Glass panels over drifting colour orbs, springy caption transitions, light sparkle at every stage.
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// The loop L(s) = K / (s (s+1) (s+2)) in unity feedback. One knob K(t) goes up and back down once. On the Bode plot the magnitude curve 20 log |L(j w)| slides
// up and down as a rigid shape by 20 log K (the phase curve does not move at all); the 0 dB crossover w_c slides along the frequency axis and the phase margin
// PM = 180 + arg L(j w_c) is the arrow from the -180 degree line up to the phase curve at w_c. It shrinks to 0 exactly at K = 6 (w_c = sqrt 2, where the
// phase is -180 degrees and |L| = K/6), and below the -180 degree line for K > 6. Under the plot the step response of the CLOSED loop follows the same knob:
// smooth, ringing, never settling, blowing up. The build asserts the maths (w_c against |L| = 1, PM against an independent complex evaluation, the shift law,
// PM > 0 iff the rightmost pole is in the left half plane, the step response against an independent RK4 integration of the differential equation).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", ink: "#14213D" }; // ink: dark navy, the text and axis colour on the glass
const STAGECOL = { 1: C.red, 2: C.blue, 3: C.purple, 4: C.red, 5: C.blue }; // the colour of each stage (the caption colour)
const STAGEGLOW = { 1: "b", 2: "b", 3: "p", 4: "r", 5: "b" }; // which state-glow orb is lit behind the plot at each stage
const W = 1080,
  H = 1920,
  DUR = 18.0;
const SPS = 720;
const BODE = { x0: 170, w: 760 }; // the frequency axis: w = 0.1 .. 10 on a log scale
const MAG = { top: 372, h: 170, hi: 40, lo: -60 }; // 20 log |L| in dB
const PH = { top: 574, h: 160, hi: -80, lo: -280 }; // arg L in degrees
const PLOT = { x0: 170, w: 760, y0: 984, sc: 69, T: 12, top: 790, h: 250 }; // the step response (tau in 0..12)
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const KC = 6; // the critical gain: s^3 + 3 s^2 + 2 s + K has a pair on the imaginary axis at K = 6
const KBREAK = 1.6; // below this gain the loop is in the low-gain regime of the first caption (the phase margin is still wide)

// ------------------------------------------------------------------ the gain knob: low, up to 2.5, up to the critical 6 (hold), up to 10, back to low
const KA = 0.25,
  KB = 2.5,
  KD = 10;
const KSEG = [
  [-0.7, 3.5, KA, KB],
  [5.2, 7.4, KB, KC],
  [8.8, 10.8, KC, KD],
  [12.0, 16.0, KD, KA],
]; // [t0, t1, from, to]: a sine ease inside each, short holds between. The film opens inside the first rise (it started 0.7 s before the seam), so the knob already moves in frame 1
const Kof = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  let level = KA;
  for (const [, t1, , b] of KSEG) if (x >= t1) level = b;
  for (const [t0, t1, a, b] of KSEG)
    for (const xx of [x, x - DUR])
      if (xx > t0 && xx < t1) return a + (b - a) * ez((xx - t0) / (t1 - t0));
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
// the Bode quantities of L(j w) = K / (j w (j w + 1) (j w + 2))
const magL = (K, w) => K / (w * Math.sqrt(1 + w * w) * Math.sqrt(4 + w * w));
const dB = (K, w) => 20 * Math.log10(magL(K, w));
const phaseDeg = (w) => -90 - (Math.atan(w) * 180) / Math.PI - (Math.atan(w / 2) * 180) / Math.PI;
const wcOf = (K) => {
  // the 0 dB crossover: w^2 (1 + w^2)(4 + w^2) = K^2, increasing in w, solved by bisection
  let a = 1e-6,
    b = 50;
  for (let i = 0; i < 200; i++) {
    const m = (a + b) / 2;
    if (m * m * (1 + m * m) * (4 + m * m) < K * K) a = m;
    else b = m;
  }
  return (a + b) / 2;
};
const pmOf = (K) => 180 + phaseDeg(wcOf(K));

// ------------------------------------------------------------------ the camera: four poses, never still
const POSES = {
  wide: [540, 715, 0.92], // [centre x, centre y (canvas px), zoom]: the whole Bode plot (every tick) and the whole step response: nothing is ever cut, so the picture is read the same way at every K
};
const HOLDS = [["wide", 0, 18]];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [];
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
const PUNCH = { amp: 0.04, dur: 0.9 }; // a short zoom pulse after every caption swap (closed: zero at the seam)
const punch = (t) => {
  let s = 0;
  for (const [ts] of SWAPS) {
    const x = (t - ts) / PUNCH.dur;
    if (x > 0 && x < 1) s += Math.pow(Math.sin(Math.PI * x), 2) * (1 - x);
  }
  return 1 + PUNCH.amp * s;
};
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)) * punch(t),
  ];
};

// ------------------------------------------------------------------ the stages of the captions (by time)
const SWAPS = [
  [1.6, 2],
  [7.6, 3],
  [9.4, 4],
  [13.6, 5],
  [16.6, 1],
]; // [time, caption id]: 2 once the poles have left the real axis, 3 at K = 6, 4 once K > 6, 5 once K < 6 again, 1 once the loop is home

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
  // 2b. the Bode picture: the crossover, the phase margin by an independent complex evaluation, the shift law, the -180 degree point, PM > 0 iff stable
  for (let q = 0; q < 200; q++) {
    const K = 0.1 + rnd() * (KD - 0.1);
    const wc = wcOf(K);
    near(magL(K, wc), 1, 1e-10, "|L(j w_c)| = 1 at K = " + K);
    const jw = [0, wc];
    const den = cm(cm(jw, [1, wc]), [2, wc]); // j w (1 + j w)(2 + j w)
    const Lv = cdv([K, 0], den);
    near(Math.hypot(Lv[0], Lv[1]), 1, 1e-10, "complex |L| = 1 at w_c, K = " + K);
    let pmC = 180 + (Math.atan2(Lv[1], Lv[0]) * 180) / Math.PI;
    if (pmC > 180) pmC -= 360; // arg wraps at -180: the margin of a loop past -180 is negative
    near(pmC, pmOf(K), 1e-7, "phase margin by the complex evaluation at K = " + K);
    const w = Math.pow(10, -1 + 2 * rnd()),
      K2 = 0.1 + rnd() * 9.9;
    near(
      dB(K, w) - dB(K2, w),
      20 * Math.log10(K / K2),
      1e-10,
      "the magnitude curve moves by 20 log K (rigid shift)",
    );
    if (Math.abs(K - KC) > 0.02 && pmOf(K) > 0 !== K < KC)
      fail(`PM sign against Routh at K = ${K}`);
    if (Math.abs(K - KC) > 0.02 && pmOf(K) > 0 !== sigmaMax(K) < 0)
      fail(`PM sign against the poles at K = ${K}`);
  }
  near(phaseDeg(Math.SQRT2), -180, 1e-12, "the phase is -180 degrees at w = sqrt 2");
  near(magL(KC, Math.SQRT2), 1, 1e-12, "|L(j sqrt 2)| = 1 at K = 6 (gain margin 6 / K)");
  near(pmOf(KC), 0, 1e-9, "the phase margin is 0 at K = 6");
  near(wcOf(KC), Math.SQRT2, 1e-9, "the crossover is sqrt 2 at K = 6");
  if (!(pmOf(KA) > 70 && pmOf(KB) > 15 && pmOf(KB) < 40 && pmOf(KD) < -5))
    fail("the margins at the stages: " + [KA, KB, KD].map(pmOf).join(", "));
  {
    // the overshoot grows as the margin falls
    let prev = 0;
    for (const K of [0.25, 1, 2.5, 4, 5.5]) {
      let m = 0;
      for (let i = 0; i <= 3000; i++) m = Math.max(m, yStep(K, i / 100));
      if (!(m >= prev - 1e-9)) fail("overshoot is not monotone as PM falls, K = " + K);
      prev = m;
    }
  }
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
    const g = SWAPS.reduce((k, [ts, gg]) => (t >= ts + 0.4 ? gg : k), 1);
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
    if (t1 - t0 < 0.75 && !(t0 === 0 || t1 === DUR))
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
  // 6b. no label is sliced by the edge of the camera window: in every hold (and in the first and last frames) each label is wholly inside or wholly outside, with a margin
  const LABELS = {
    "|L| dB": [764, 370, 856, 410],
    phi: [790, 572, 830, 612],
    omega: [946, 736, 986, 776],
    y: [168, 786, 204, 822],
    t: [904, 982, 934, 1022],
  };
  // the tick numbers too (they are drawn at fixed world positions): the dB ticks, the degree ticks, the omega ticks and the three step-plot ticks
  for (const db of [40, 20, 0, -20, -40, -60]) {
    const yy = MAG.top + (MAG.h * (MAG.hi - db)) / (MAG.hi - MAG.lo);
    LABELS["dB " + db] = [BODE.x0 - 58, yy - 13, BODE.x0 - 4, yy + 13];
  }
  for (const dg of [-90, -180, -270]) {
    const yy = PH.top + (PH.h * (PH.hi - dg)) / (PH.hi - PH.lo);
    LABELS["deg " + dg] = [BODE.x0 - 62, yy - 13, BODE.x0 - 4, yy + 13];
  }
  for (const [w, wd] of [
    [0.1, 36],
    [1, 20],
    [10, 36],
  ]) {
    const xx = BODE.x0 + (BODE.w * (Math.log10(w) + 1)) / 2;
    LABELS["w " + w] = [xx - wd / 2, PH.top + PH.h + 9, xx + wd / 2, PH.top + PH.h + 35];
  }
  for (const [nm, v] of [
    ["0", 0],
    ["1", 1],
    ["2", 2],
  ]) {
    const yy = PLOT.y0 - (1 + 1.8 * Math.tanh((v - 1) / 1.8)) * PLOT.sc;
    LABELS["y " + nm] = [PLOT.x0 - 30, yy - 13, PLOT.x0 - 6, yy + 13];
  }
  const viewOf = (tt) => {
    const [cx, cy, z] = cam(tt);
    return [cx - 450 / z, cy - 380 / z, cx + 450 / z, cy + 380 / z];
  };
  const MARG = 10;
  const checkLabels = (tt, what) => {
    const v = viewOf(tt);
    for (const [nm, r] of Object.entries(LABELS)) {
      const inside =
        r[0] >= v[0] + MARG && r[1] >= v[1] + MARG && r[2] <= v[2] - MARG && r[3] <= v[3] - MARG;
      const outside =
        r[2] <= v[0] - MARG || r[3] <= v[1] - MARG || r[0] >= v[2] + MARG || r[1] >= v[3] + MARG;
      if (!inside && !outside)
        fail(`the label ${nm} is cut by the window edge at ${tt.toFixed(2)} s (${what})`);
    }
  };
  for (const [p, t0, t1] of HOLDS)
    for (let tt = t0; tt <= t1 + 1e-9; tt += 0.05) checkLabels(tt, p);
  // the Bode plot itself (all three: magnitude, phase, axis) must not be cut at the left or right in any hold: the plot spans x = 150..940 only in the wide view
  // 7. the caption schedule
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: w_c from |L| = 1 and PM by an independent complex evaluation (200 gains), the magnitude curve shifts rigidly by 20 log K, PM > 0 iff K < 6 iff the rightmost pole is left of the axis, at K = 6 w_c = sqrt 2, phase -180 deg, PM = 0, overshoot grows as PM falls; the poles are the roots of s^3+3s^2+2s+K (Vieta: sum -3, pairwise 2, product -K; 200 gains); Routh: stable iff K < 6 (200 gains), at K = 6 the pair is +-j sqrt 2 and the third pole -3; the step response by partial fractions equals an RK4 integration of the ODE to 2e-6 (18 cases); low gain no overshoot, K = 2.5 overshoot " +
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
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const glass = (id, x, y, w, h, r, cls = "") =>
  `<div ${id ? `id="${id}"` : ""} class="glass ${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${r}px"><i class="tint"></i><i class="sp"></i><i class="sh"></i></div>`;
const orbs = `<div id="orbs" data-layout-ignore>
<div class="orb" id="o1" style="left:-220px;top:80px;width:760px;height:760px;background:radial-gradient(closest-side,rgba(255,150,196,.95),rgba(255,150,196,0))"></div>
<div class="orb" id="o2" style="left:600px;top:560px;width:820px;height:820px;background:radial-gradient(closest-side,rgba(120,190,255,.95),rgba(120,190,255,0))"></div>
<div class="orb" id="o3" style="left:-260px;top:1260px;width:820px;height:820px;background:radial-gradient(closest-side,rgba(190,165,255,.95),rgba(190,165,255,0))"></div>
<div class="orb" id="o4" style="left:560px;top:1380px;width:620px;height:620px;background:radial-gradient(closest-side,rgba(255,190,150,.55),rgba(255,190,150,0))"></div>
<div class="orb sg" id="sgb" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(0,136,255,.45),rgba(0,136,255,0));opacity:1"></div>
<div class="orb sg" id="sgp" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(176,38,255,.42),rgba(176,38,255,0));opacity:0"></div>
<div class="orb sg" id="sgr" style="left:90px;top:300px;width:900px;height:900px;background:radial-gradient(closest-side,rgba(255,0,68,.34),rgba(255,0,68,0));opacity:0"></div>
</div>`;
const header = `
${orbs}
${glass("hp", 90, 112, 900, 190, 46)}
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{ONE KNOB, ONE MARGIN}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THE BODE PLOT AND THE STEP RESPONSE")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.07)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.ink, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("GAIN ") + "K", C.ink),
  lab("lSg", 540, 1138, 290, 24, it("CROSSOVER ") + "\\omega_c", C.ink),
  lab("lMg", 840, 1138, 290, 24, it("PHASE MARGIN"), C.ink),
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
const bn = (id, l1, l2, op, col) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2" style="color:${col}">${tx(l2)}</div></div>`;
const CAP = {
  1: {
    c: [it("LOW GAIN: A WIDE MARGIN"), C.red, 40],
    f: ["L(j\\omega)=\\tfrac{K}{j\\omega(j\\omega+1)(j\\omega+2)}", 42],
    b: [it("THE CURVE CROSSES 0 DB EARLY"), it("THE PHASE IS FAR FROM ") + "{-}180^{\\circ}"],
  },
  2: {
    c: [it("MORE GAIN: THE CURVE SLIDES UP"), C.blue, 40],
    f: ["|L|\\ \\to\\ K\\,|L|", 56],
    b: [it("THE WHOLE CURVE SHIFTS BY 20 LOG K"), it("THE MARGIN ARROW SHRINKS")],
  },
  3: {
    c: [it("K=6: THE MARGIN IS ZERO"), C.purple, 40],
    f: ["K_c=6,\\ \\omega_c=\\sqrt{2}", 50],
    b: [it("THE CROSSOVER LANDS ON ") + "{-}180^{\\circ}", it("THE STEP NEVER SETTLES")],
  },
  4: {
    c: [it("TOO MUCH GAIN: NEGATIVE MARGIN"), C.red, 40],
    f: ["PM<0", 56],
    b: [
      it("THE PHASE AT CROSSOVER IS BELOW ") + "{-}180^{\\circ}",
      it("THE STEP RESPONSE BLOWS UP"),
    ],
  },
  5: {
    c: [it("TURN IT DOWN: THE MARGIN RETURNS"), C.blue, 40],
    f: ["K<6\\ \\Rightarrow\\ PM>0", 50],
    b: [it("THE CURVE SLIDES BACK DOWN"), it("THE RINGING CALMS")],
  },
};
const GS = [1, 2, 3, 4, 5];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0, STAGECOL[g])).join("\n");
const banner = `<div id="banner" class="glass" style="left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px"><i class="tint" style="background:rgba(255,0,68,.10)"></i><i class="sp"></i><i class="sh"></i>${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}

// ------------------------------------------------------------------ the music-box notes: when the gain crosses 1 (0 dB: the magnitude curve passes its own reference) and K = 6
const EDGES = [];
{
  const N = Math.round(DUR * SPS);
  const all = [];
  for (const kc of [1.0, KC]) {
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
  JSON.stringify({ dur: DUR, KA, KSEG, KBREAK, KC, EDGES, swaps: SWAPS, cues: CUES }),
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
html,body{background:#F3F5FC;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;overflow:hidden;background-color:#F3F5FC;
  background-image:linear-gradient(rgba(110,130,190,.10) 2px,transparent 2px),linear-gradient(90deg,rgba(110,130,190,.10) 2px,transparent 2px),
    radial-gradient(1000px 1000px at 0% 0%,#FFC6DC 0%,rgba(255,198,220,0) 62%),
    radial-gradient(900px 1100px at 100% 38%,#B9DCFF 0%,rgba(185,220,255,0) 64%),
    radial-gradient(1100px 1000px at 0% 100%,#D6C7FF 0%,rgba(214,199,255,0) 64%);
  background-size:60px 60px,60px 60px,100% 100%,100% 100%,100% 100%}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.orb{position:absolute;border-radius:50%;will-change:transform}
/* Liquid Glass: frosted translucent white, backdrop blur, a bright rim lit from the top left, a soft coloured drop shadow, a specular highlight and a sheen that sweeps across at every stage */
.glass{position:absolute;overflow:hidden;
  background:linear-gradient(135deg,rgba(255,255,255,.66) 0%,rgba(255,255,255,.30) 48%,rgba(255,255,255,.44) 100%);
  -webkit-backdrop-filter:blur(26px) saturate(1.7);backdrop-filter:blur(26px) saturate(1.7);
  border:1.5px solid rgba(255,255,255,.78);
  box-shadow:0 34px 60px -26px rgba(70,80,170,.36),0 10px 22px -10px rgba(70,80,170,.22),inset 0 2px 0 rgba(255,255,255,.95),inset 0 -2px 0 rgba(255,255,255,.35),inset 0 0 46px rgba(255,255,255,.28)}
.glass>i{position:absolute;display:block;pointer-events:none}
.glass>i.tint{left:0;top:0;right:0;bottom:0;background:rgba(255,255,255,0)}
.glass>i.sp{left:0;top:0;right:0;bottom:0;background:radial-gradient(120% 70% at 12% -8%,rgba(255,255,255,.75),rgba(255,255,255,0) 58%),radial-gradient(90% 60% at 100% 112%,rgba(255,255,255,.35),rgba(255,255,255,0) 60%)}
.glass>i.sh{left:0;top:-12%;width:30%;height:124%;background:linear-gradient(100deg,rgba(255,255,255,0),rgba(255,255,255,.7) 50%,rgba(255,255,255,0));transform:translateX(-130%) skewX(-18deg)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{border-radius:30px;border:2px solid rgba(255,0,68,.5)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:${C.ink};white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(20,33,61,.84);line-height:1.15}
.ba .l2{font-size:38px;line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = {
  DUR,
  KA,
  KSEG,
  KC,
  KD,
  BODE,
  MAG,
  PH,
  PLOT,
  POSES,
  HOLDS,
  MOVES,
  DRIFT,
  SWAPS,
  CUES,
  PA,
  PB,
  STAGECOL,
  STAGEGLOW,
  PUNCH,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Bode Margin (Liquid Glass)</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
${glass("pa", PA[0], PA[1], PA[2], PA[3], 44)}
${[240, 540, 840].map((cx, i) => glass("chip" + i, cx - 135, PB[1], 270, PB[3], 34, "chip")).join("\n")}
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
