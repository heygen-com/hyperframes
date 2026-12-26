// THE DAMPING KNOB: ZERO, UNDERDAMPED (TWO VALUES), CRITICAL, OVERDAMPED, AND BACK (12.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// The second-order system T(s) = wn^2 / (s^2 + 2 zeta wn s + wn^2), wn = 2 rad/s. The damping ratio holds at five values, one per stage
// (0, 0.2, 0.5, 1, 1.5), moves between them in 0.4 s eases and returns fast from 1.5 to 0 (through the underdamped values), where the loop closes.
// The page draws, from zeta(t) alone, the two poles, the readouts and the unit-step response with a cursor that runs along it. The build asserts
// the physics: the step formula against a numerical integration of y'' + 2 zeta wn y' + wn^2 y = wn^2, the overshoot law, the peak time, the
// poles, the closure of the loop, the stage of every caption and the length of every hold.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 12.0;
const SPS = 720;
const NN = Math.round(DUR * SPS);
const WN = 2; // natural frequency, rad/s
const ZMAX = 1.5;
const TAU = 8; // seconds of the step response on the plot
const P = 1.5; // seconds the cursor takes to run along the response

// ------------------------------------------------------------------ zeta(t): holds at 0 (around the loop point), 0.2, 0.5, 1, 1.5, then a fast return to 0
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const HOLDS = [
  [0.2, 1.3, 3.1],
  [0.5, 3.5, 5.3],
  [1.0, 5.7, 7.5],
  [1.5, 7.9, 9.7],
]; // [zeta, start, end] of each hold; 0 holds from 11.1 s through the loop point to 0.9 s
const MOVES = [
  [0, 0.2, 0.9, 1.3],
  [0.2, 0.5, 3.1, 3.5],
  [0.5, 1.0, 5.3, 5.7],
  [1.0, 1.5, 7.5, 7.9],
  [1.5, 0, 9.7, 11.1], // the fast return
]; // [from, to, t0, t1]
const zeta = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  for (const [a, b, t0, t1] of MOVES)
    if (x >= t0 && x < t1) return a + (b - a) * ez((x - t0) / (t1 - t0));
  for (const [v, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return v;
  return 0;
};
const ZT = new Array(NN + 1);
for (let i = 0; i <= NN; i++) ZT[i] = Math.round(zeta(i / SPS) * 1e12) / 1e12;
ZT[NN] = ZT[0];
const Zt = (t) => {
  const f = (((t % DUR) + DUR) % DUR) * SPS,
    i = Math.min(NN - 1, Math.floor(f));
  return ZT[i] + (ZT[i + 1] - ZT[i]) * (f - i);
};

// ------------------------------------------------------------------ the physics: the unit-step response of T(s)
function step(z, t) {
  if (Math.abs(z - 1) < 1e-9) return 1 - (1 + WN * t) * Math.exp(-WN * t);
  if (z > 1) {
    const r = Math.sqrt(z * z - 1),
      p1 = WN * (-z + r),
      p2 = WN * (-z - r);
    return 1 + (p2 * Math.exp(p1 * t) - p1 * Math.exp(p2 * t)) / (p1 - p2);
  }
  const s = Math.sqrt(1 - z * z),
    wd = WN * s;
  return 1 - Math.exp(-z * WN * t) * (Math.cos(wd * t) + (z / s) * Math.sin(wd * t));
}
const overshoot = (z) => (z >= 1 ? 0 : Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z)));

// ------------------------------------------------------------------ the stages of the captions (by time) and the cursor
const SWAPS = [
  [1.1, 2],
  [3.3, 3],
  [5.5, 4],
  [7.7, 5],
  [9.8, 6],
  [10.9, 1],
]; // [time, caption id]: the middle of each move; the return starts at 9.7 s and its caption follows 0.1 s later
const stageOf = (t) => {
  let g = 1;
  for (const [ts, id] of SWAPS) if (t >= ts) g = id;
  return g;
};
const EV = [];
let T0 = 0;
const lapU = (t) => {
  const f = ((((t - T0) / P) % 1) + 1) % 1;
  return f * TAU;
};
const evOf = (t0) => {
  const ev = [];
  const save = T0;
  T0 = t0;
  let prevY = null,
    prevU = null;
  for (let i = 0; i <= NN; i++) {
    const t = i / SPS,
      u = lapU(t),
      y = step(Zt(t), u) - 1;
    if (
      prevY !== null &&
      u > prevU &&
      u > 0.4 &&
      prevU > 0.4 &&
      Math.sign(y) !== Math.sign(prevY) &&
      Math.abs(y - prevY) < 0.5
    ) {
      const f = prevY / (prevY - y);
      ev.push([(i - 1 + f) / SPS, stageOf(t)]);
    }
    prevY = y;
    prevU = u;
  }
  T0 = save;
  return ev;
};
{
  let best = -1;
  for (let q = 0; q < 60; q++) {
    const t0 = (q * P) / 60;
    const ev = evOf(t0);
    if (ev.length < 12) continue;
    let md = 9;
    for (const e of ev) md = Math.min(md, e[0], DUR - e[0]);
    let gap = 9;
    for (let i = 1; i < ev.length; i++) gap = Math.min(gap, ev[i][0] - ev[i - 1][0]);
    const score = Math.min(md, gap * 4);
    if (score > best) {
      best = score;
      T0 = t0;
    }
  }
  for (const e of evOf(T0)) EV.push([Math.round(e[0] * 1e6) / 1e6, e[1]]);
}

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the profile and the loop
  near(DUR / P, Math.round(DUR / P), 1e-12, "a whole number of cursor laps in the loop");
  near(Zt(0), 0, 1e-12, "zeta is 0 at the loop point (undamped)");
  near(Zt(DUR), Zt(0), 1e-12, "zeta is continuous across the seam");
  let slopeMax = 0;
  for (let i = 1; i <= NN; i++) slopeMax = Math.max(slopeMax, Math.abs(ZT[i] - ZT[i - 1]) * SPS);
  if (slopeMax > 4) fail("zeta changes too fast: " + slopeMax);
  const sl0 = Math.abs(ZT[1] - ZT[0]) * SPS,
    sl1 = Math.abs(ZT[NN] - ZT[NN - 1]) * SPS;
  if (sl0 > 1e-9 || sl1 > 1e-9) fail("zeta must be flat at the loop point");
  // 2. the holds are exactly flat and long enough; the moves are monotonic (C1 at both ends)
  for (const [v, t0, t1] of HOLDS) {
    if (t1 - t0 < 1.5) fail(`the hold at zeta = ${v} lasts only ${(t1 - t0).toFixed(2)} s`);
    for (let i = Math.round(t0 * SPS); i <= Math.round(t1 * SPS); i++)
      if (Math.abs(ZT[i] - v) > 1e-12) fail(`zeta is not flat at ${v} (t = ${i / SPS})`);
  }
  if (11.1 > DUR - 0.8) fail("the undamped hold is too short");
  for (const [a, b, t0, t1] of MOVES) {
    let prev = a;
    for (let i = Math.round(t0 * SPS); i <= Math.round(t1 * SPS); i++) {
      const d = (ZT[i] - prev) * Math.sign(b - a);
      if (d < -1e-12) fail("a move is not monotonic at t = " + i / SPS);
      prev = ZT[i];
    }
  }
  // 3. the step formula against RK4 on y'' + 2 zeta wn y' + wn^2 y = wn^2 at random damping ratios and at the five holds
  let seed = 3;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const rk4 = (z, tEnd) => {
    const h = 1e-3,
      out = [];
    let y = 0,
      v = 0;
    const f = (yy, vv) => [vv, WN * WN - 2 * z * WN * vv - WN * WN * yy];
    for (let i = 0; i * h <= tEnd + 1e-9; i++) {
      out.push(y);
      const k1 = f(y, v),
        k2 = f(y + (h / 2) * k1[0], v + (h / 2) * k1[1]),
        k3 = f(y + (h / 2) * k2[0], v + (h / 2) * k2[1]),
        k4 = f(y + h * k3[0], v + h * k3[1]);
      y += (h / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]);
      v += (h / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
    }
    return out;
  };
  const zs = [0, 0.2, 0.5, 1, 1.5, ...Array.from({ length: 55 }, () => rnd() * ZMAX)];
  for (const z of zs) {
    const num = rk4(z, TAU);
    for (let i = 0; i < num.length; i += 250)
      if (Math.abs(num[i] - step(z, i * 1e-3)) > 1e-6)
        fail(`step(zeta = ${z}) at ${i * 1e-3}: ${step(z, i * 1e-3)} vs integration ${num[i]}`);
  }
  for (const d of [1e-3, 1e-4, 1e-5])
    for (const s of [-1, 1])
      near(
        step(1 + s * d, 1.5),
        step(1, 1.5),
        2e-3,
        "the response is continuous through critical damping",
      );
  for (let i = 0; i <= 400; i++)
    near(step(0, i * 0.02), 1 - Math.cos(WN * i * 0.02), 1e-12, "undamped: 1 - cos(wn t)");
  // 4. the overshoot law and the peak time (zeta < 1), including the two underdamped holds
  for (let q = 0; q < 80; q++) {
    const z = q === 0 ? 0 : q === 1 ? 0.2 : q === 2 ? 0.5 : rnd() * 0.98;
    const wd = WN * Math.sqrt(1 - z * z);
    let mx = 0,
      at = 0;
    for (let i = 0; i <= 200000; i++) {
      const t = i * 1e-4,
        y = step(z, t);
      if (y > mx + 1e-12) {
        mx = y;
        at = t;
      }
    }
    near(mx - 1, overshoot(z), 2e-4, `overshoot at zeta = ${z}`);
    near(at, Math.PI / wd, 2e-3, `peak time at zeta = ${z}`);
  }
  near(overshoot(0.2), 0.5266, 1e-3, "Mp(0.2) = 53 %");
  near(overshoot(0.5), 0.163, 1e-3, "Mp(0.5) = 16 %");
  for (let q = 0; q < 40; q++) {
    const z = 1 + rnd() * (ZMAX - 1);
    for (let i = 0; i <= 2000; i++)
      if (step(z, i * 0.01) > 1 + 1e-9) fail(`overshoot at zeta = ${z} >= 1`);
  }
  // 5. the poles: roots of s^2 + 2 zeta wn s + wn^2; on the circle of radius wn for zeta < 1
  for (let q = 0; q < 200; q++) {
    const z = rnd() * ZMAX;
    if (z < 1) {
      const re = -z * WN,
        im = WN * Math.sqrt(1 - z * z);
      near(
        re * re - im * im + 2 * z * WN * re + WN * WN,
        0,
        1e-12,
        "the pole is a root (real part)",
      );
      near(2 * re * im + 2 * z * WN * im, 0, 1e-12, "the pole is a root (imaginary part)");
      near(Math.hypot(re, im), WN, 1e-12, "the pole is on the circle |s| = wn");
      near(Math.cos(Math.atan2(im, -re)), z, 1e-12, "cos(angle) = zeta");
    } else {
      for (const s of [-1, 1]) {
        const p = WN * (-z + s * Math.sqrt(z * z - 1));
        near(p * p + 2 * z * WN * p + WN * WN, 0, 1e-9, "the real pole is a root");
      }
    }
  }
  // 6. the captions: every swap falls inside its move, on the 0.1 s grid, with room before the seam
  const inMove = (t, k) => t >= MOVES[k][2] && t <= MOVES[k][3];
  [0, 1, 2, 3].forEach((k) => {
    const sw = SWAPS[k][0];
    if (!inMove(sw, k)) fail(`swap ${sw} is outside move ${k}`);
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  });
  if (!(Zt(SWAPS[4][0]) < 1.5 && Zt(SWAPS[4][0]) > 1.3))
    fail("the return caption must come as zeta leaves 1.5: zeta = " + Zt(SWAPS[4][0]));
  if (!(Zt(SWAPS[5][0]) < 0.1))
    fail("the last caption must come as zeta reaches 0: zeta = " + Zt(SWAPS[5][0]));
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  // 7. the cursor crossings (rings): none on top of another, and each one sits on the final value
  let seam = 9,
    gap = 9;
  EV.forEach((e, i) => {
    seam = Math.min(seam, e[0], DUR - e[0]);
    if (i) gap = Math.min(gap, e[0] - EV[i - 1][0]);
  });
  if (EV.length < 12) fail("too few crossings: " + EV.length);
  if (seam < 0.02) fail("a crossing sits " + seam + " s from the loop point");
  if (gap < 0.03) fail("two crossings are only " + gap + " s apart");
  for (const [t] of EV)
    near(step(Zt(t), lapU(t)), 1, 2e-4, "the cursor is on the final value at a crossing");
  console.log(
    "maths ok: the loop closes (zeta 0, holds 0.2 / 0.5 / 1 / 1.5, fast return to 0; 8 cursor laps; flat at the seam); step response = integration of y'' + 2 zeta wn y' + wn^2 y = wn^2 (60 ratios incl. the five holds; undamped = 1 - cos wn t); overshoot exp(-pi z / sqrt(1 - z^2)) and peak time pi / wd (80 ratios; Mp 53 % and 16 %); poles on |s| = wn; swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; holds " +
      HOLDS.map((h) => (h[2] - h[1]).toFixed(1)).join(" / ") +
      " s; " +
      EV.length +
      " crossings (closest to the seam " +
      seam.toFixed(2) +
      " s, closest pair " +
      (gap * 1000).toFixed(0) +
      " ms), cursor phase " +
      T0.toFixed(2),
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
const PA = [90, 330, 900, 520]; // the s-plane and the readouts
const PB = [90, 872, 900, 388]; // the step response
const SP = { ox: 350, oy: 610, s: 48 }; // the s-plane: origin and pixels a unit
const PL = { x0: 190, x1: 860, y0: 1215, ys: 110, tmax: TAU }; // the plot: time 0 at x0, y = 0 at y0

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE DAMPING KNOB}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("FROM ZERO DAMPING TO CRITICAL AND BACK")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const labels = [
  lab("lPlane", 290, 366, 360, 24, it("THE CLOSED-LOOP POLES"), C.blue),
  lab("lK", 650, 400, 300, 22, it("DAMPING RATIO ") + "\\zeta", C.white),
  lab("lZ", 650, 520, 300, 22, it("OVERSHOOT"), C.white),
  lab("lM", 650, 640, 300, 22, it("RINGING FREQUENCY ") + "\\omega_{d}", C.white),
  lab(
    "lStep",
    540,
    904,
    700,
    24,
    it("THE STEP RESPONSE: THE OUTPUT AFTER A JUMP IN THE INPUT"),
    C.purple,
  ),
  lab("lT", 560, 1240, 300, 22, it("TIME"), C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the six regimes (the first is on screen in the first frame)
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
    c: [it("NO DAMPING: IT NEVER STOPS RINGING"), C.red, 40],
    f: ["\\zeta=0\\;\\Rightarrow\\;M_{p}=100\\%", 50],
    b: [it("THE POLES SIT ON THE IMAGINARY AXIS"), it("A PURE OSCILLATION, FOREVER")],
  },
  2: {
    c: [it("UNDERDAMPED: ZETA = 0.2, LONG RINGING"), C.blue, 36],
    f: ["\\zeta=0.2\\;\\Rightarrow\\;M_{p}=53\\%", 50],
    b: [it("THE POLES ARE CLOSE TO THE IMAGINARY AXIS"), it("THE RINGING DIES OUT SLOWLY")],
  },
  3: {
    c: [it("UNDERDAMPED: ZETA = 0.5, SHORT RINGING"), C.purple, 36],
    f: ["\\zeta=0.5\\;\\Rightarrow\\;M_{p}=16\\%", 50],
    b: [it("THE POLES MOVE AWAY FROM THE AXIS"), it("THE RINGING DIES OUT QUICKLY")],
  },
  4: {
    c: [it("ZETA = 1: CRITICAL, NO OVERSHOOT"), C.red, 40],
    f: ["\\zeta=1\\;\\Rightarrow\\;M_{p}=0", 50],
    b: [it("THE POLES MEET ON THE REAL AXIS"), it("FASTEST RISE, NO OVERSHOOT")],
  },
  5: {
    c: [it("OVERDAMPED: SLOW AND SMOOTH"), C.blue, 42],
    f: ["\\zeta>1\\;\\Rightarrow\\;M_{p}=0", 50],
    b: [it("THE POLES SPLIT ALONG THE REAL AXIS"), it("THE SLOW ONE SETS THE PACE")],
  },
  6: {
    c: [it("BACK TO UNDERDAMPED, FAST"), C.purple, 42],
    f: ["\\zeta\\downarrow\\;\\Rightarrow\\;M_{p}\\uparrow", 50],
    b: [it("THE POLES RUSH BACK TO THE CIRCLE"), it("AND THE LOOP STARTS AGAIN")],
  },
};
const GS = [1, 2, 3, 4, 5, 6];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const BN = { x: 130, y: 1450, w: 820, h: 96 };
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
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
  JSON.stringify({ dur: DUR, SPS, P, T0, WN, ZMAX, TAU, ZT, EV, swaps: SWAPS, cues: CUES }),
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
.ba .l1{font-size:26px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = {
  DUR,
  SPS,
  P,
  T0,
  WN,
  ZMAX,
  ZT,
  EV,
  SWAPS,
  CUES,
  PA,
  PB,
  SP,
  PL,
  TAU,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>The Damping Knob</title>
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
