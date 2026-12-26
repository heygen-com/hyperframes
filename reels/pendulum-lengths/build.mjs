// THE PHYSICS OF THE PENDULUM WAVE: WHY THE LENGTHS FOLLOW 1/n^2 (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// Eight pendulums hang from one beam. Pendulum i makes n_i = 15 + i swings while the film runs (18 s), so its period is T_i = 18 / n_i s and (small swings)
// its length is L_i = g T_i^2 / (4 pi^2): from 35.8 cm down to 16.6 cm, L_i proportional to 1 / n_i^2. All are released together at the right-hand end of their swing,
// so at t = 18 s every pendulum has made a whole number of swings and the row is in line again: the film closes on itself. The same first and last pendulum with
// the lengths in equal steps (a straight line from L_0 to L_7) gives non-integer swing counts n_i = n_0 sqrt(L_0 / L_i): that row drifts and never lines up (shown as a
// red ghost row in the last stage). The build checks the physics (T and L against g), the 1/n^2 law, the alignment at the seam, the ghost row's lack of alignment while it
// is on screen, the camera, and the captions against the picture. The motion is the small-angle model theta_i = A cos(2 pi n_i t / 18).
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

// ------------------------------------------------------------------ the pendulums
const NP = 8;
const N0 = 15;
const NSW = Array.from({ length: NP }, (_, i) => N0 + i); // swings in the film
const G = 9.81;
const Tper = NSW.map((n) => DUR / n); // periods, s
const Lm = Tper.map((T) => (G * T * T) / (4 * Math.PI * Math.PI)); // lengths, m
const K = 144000; // pixels: the drawn length of pendulum i is K / n_i^2
const Lpx = NSW.map((n) => K / (n * n));
const AMP = 0.14; // swing amplitude, rad (8 degrees)
const theta = (i, t) => AMP * Math.cos((TAU2 * NSW[i] * t) / DUR);
// the wrong design: the same first and last pendulum, the lengths in equal steps
const LpxG = Lpx.map((_, i) => Lpx[0] + ((Lpx[NP - 1] - Lpx[0]) * i) / (NP - 1));
const NG = LpxG.map((l) => N0 * Math.sqrt(Lpx[0] / l)); // n_i = n_0 sqrt(L_0 / L_i): not whole numbers
const order = (ns, t) => {
  // |mean of the phasors|: 1 when the row is in line
  let a = 0,
    b = 0;
  for (const n of ns) {
    a += Math.cos((TAU2 * n * t) / DUR);
    b += Math.sin((TAU2 * n * t) / DUR);
  }
  return Math.hypot(a, b) / ns.length;
};
const GHOST = [14.0, 16.3]; // when the wrong row is on screen
const STEP0 = 5.2,
  STEPW = 0.65; // pendulum i is highlighted during [STEP0 + i STEPW, STEP0 + (i + 1) STEPW)

(function assertPhysics() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. T = 2 pi sqrt(L / g) and n T = 18 for every pendulum; the 1/n^2 law
  for (let i = 0; i < NP; i++) {
    near(TAU2 * Math.sqrt(Lm[i] / G), Tper[i], 1e-12, "T = 2 pi sqrt(L/g)");
    near(NSW[i] * Tper[i], DUR, 1e-12, "n T = 18 s");
    near(Lm[i] / Lm[0], Math.pow(N0 / NSW[i], 2), 1e-12, "L_i / L_0 = (n_0 / n_i)^2");
    near(
      Lpx[i] / Lpx[0],
      Lm[i] / Lm[0],
      1e-12,
      "the drawn lengths are proportional to the real ones",
    );
    if (i > 0 && !(Lm[i] < Lm[i - 1])) fail("lengths must fall along the row");
  }
  // 2. the row is in line at the start and at the seam, every bob in the same place
  near(order(NSW, 0), 1, 1e-12, "in line at t = 0");
  near(order(NSW, DUR), 1, 1e-9, "in line at t = 18 s");
  for (let i = 0; i < NP; i++) near(theta(i, 0), theta(i, DUR), 1e-9, "the bob closes on itself");
  // the row is not in line in between (a wave), except at the ends
  let maxMid = 0;
  for (let t = 1.0; t < DUR - 1.0; t += 0.01) maxMid = Math.max(maxMid, order(NSW, t));
  if (!(maxMid < 0.9)) fail("the row stays too close to in-line in the middle: " + maxMid);
  // 3. the wrong row: same ends, whole numbers only at the ends, never in line while it is on screen and not at the seam either
  near(NG[0], 15, 1e-12, "ghost n_0");
  near(NG[NP - 1], 22, 1e-12, "ghost n_7");
  if (NG.slice(1, NP - 1).filter((n) => Math.abs(n - Math.round(n)) > 0.05).length < 5)
    fail("too many ghost swing counts are nearly whole: " + NG.join(", "));
  for (let t = GHOST[0]; t <= GHOST[1]; t += 0.01)
    if (order(NG, t) > 0.8) fail("the wrong row is in line at " + t);
  if (!(order(NG, DUR) < 0.6))
    fail("the wrong row must not be in line at the seam: " + order(NG, DUR));
  if (!(Math.abs(AMP) < 0.2)) fail("small angle");
  // the pendulum bobs must stay on screen and clear of the beam labels
  console.log(
    `physics ok: n = ${NSW[0]}..${NSW[NP - 1]} swings in 18 s, T = ${Tper[0].toFixed(3)}..${Tper[NP - 1].toFixed(3)} s, L = ${(100 * Lm[0]).toFixed(1)}..${(100 * Lm[NP - 1]).toFixed(1)} cm, L ~ 1/n^2 (ratio ${(Lm[0] / Lm[NP - 1]).toFixed(3)} = (22/15)^2); in line at t = 0 and 18 s, at most ${maxMid.toFixed(2)} in between; equal-step lengths give n = ${NG.map((n) => n.toFixed(2)).join(", ")} and never line up (order <= ${Math.max(...Array.from({ length: 241 }, (_, k) => order(NG, GHOST[0] + k * 0.01))).toFixed(2)} while shown)`,
  );
})();

// ------------------------------------------------------------------ the camera: six poses, never still
const POSES = {
  wide: [540, 700, 1.0], // [centre x, centre y (canvas px), zoom]: the beam, all eight strings and bobs
  bobs: [540, 880, 1.08], // the row of bobs
  left: [420, 700, 1.15], // the long pendulums
  right: [700, 740, 1.15], // the short pendulums
};
const HOLDS = [
  ["wide", 0, 1.2],
  ["bobs", 2.2, 4.2],
  ["left", 5.2, 6.4],
  ["right", 9.4, 10.4],
  ["wide", 11.4, 12.6],
  ["bobs", 13.6, 15.6],
  ["wide", 16.6, 18.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "bobs", 1.2, 2.2, "ez"],
  ["bobs", "left", 4.2, 5.2, "ezE"],
  ["left", "right", 6.4, 9.4, "ez"],
  ["right", "wide", 10.4, 11.4, "ezE"],
  ["wide", "bobs", 12.6, 13.6, "ezE"],
  ["bobs", "wide", 15.6, 16.6, "ez"],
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
const DRIFT = { ax: 22, fx: 3, px: 0.6, ay: 16, fy: 4, py: 1.9, az: 0.045, fz: 3, pz: 2.6 };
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
  [4.6, 2],
  [10.8, 3],
  [13.4, 4],
  [16.6, 1],
]; // [time, caption id]; the last one returns to the first caption
const CURVE = [11.2, 13.4]; // the 1/n^2 curve through the rest positions is emphasised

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
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  // the captions tell the truth about what is on screen: the stepping through the pendulums sits under caption 2, the emphasised curve under caption 3,
  // the wrong row under caption 4; nothing of the three is on screen in the first or the last frame
  const sw = Object.fromEntries(SWAPS.map(([t, g]) => [g, t]));
  if (!(STEP0 >= sw[2] + 0.4 && STEP0 + NP * STEPW <= sw[3]))
    fail("the stepping must sit under caption 2");
  if (!(CURVE[0] >= sw[3] + 0.4 - 1e-9 && CURVE[1] <= sw[4]))
    fail("the curve must sit under caption 3");
  if (!(GHOST[0] >= sw[4] + 0.4 && GHOST[1] <= SWAPS[3][0]))
    fail("the wrong row must sit under caption 4");
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; stepping, curve and wrong row each under the caption that names them",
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
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE PENDULUM WAVE}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("WHY THE LENGTHS FOLLOW ") + "1/n^{2}") })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("SWINGS IN 18 S"), C.white),
  lab("lSg", 540, 1138, 290, 24, it("PERIOD T (S)"), C.white),
  lab("lMg", 840, 1138, 290, 24, it("LENGTH L (CM)"), C.white),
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
    c: [it("EIGHT PENDULUMS, EIGHT LENGTHS"), C.red, 40],
    f: ["T=2\\pi\\sqrt{\\tfrac{L}{g}}", 54],
    b: [it("A LONGER STRING SWINGS MORE SLOWLY"), it("THE ROW IS IN LINE ONLY AT THE ENDS")],
  },
  2: {
    c: [it("ONE MORE SWING EACH"), C.blue, 40],
    f: ["n_i=15+i,\\ \\ T_i=\\tfrac{18}{n_i}", 50],
    b: [
      it("PENDULUM ") + "i" + it(" SWINGS ") + "15+i" + it(" TIMES IN 18 S"),
      it("LINED UP AGAIN AT THE END"),
    ],
  },
  3: {
    c: [it("THE LENGTH FALLS AS ") + "1/n^{2}", C.purple, 40],
    f: ["L_i=\\dfrac{gT_i^{2}}{4\\pi^{2}}\\ \\propto\\ \\dfrac{1}{n_i^{2}}", 46],
    b: [it("T GOES AS THE SQUARE ROOT OF L"), it("SO L GOES AS 1 OVER n SQUARED")],
  },
  4: {
    c: [it("EQUAL STEPS IN LENGTH: NO REUNION"), C.red, 38],
    f: ["n_i=n_0\\sqrt{\\tfrac{L_0}{L_i}}", 50],
    b: [it("EQUAL STEPS GIVE NON-WHOLE SWING COUNTS"), it("THE ROW NEVER LINES UP AGAIN")],
  },
};
const GS = [1, 2, 3, 4];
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
// the notes of the sound: one per pendulum as it is highlighted, and a muted note when the wrong row appears and goes
const STEPS = Array.from({ length: NP }, (_, i) => [
  Math.round((STEP0 + i * STEPW) * 1000) / 1000,
  i,
]);
const GH = [GHOST[0], GHOST[1]];
{
  const bells = CUES.map((c) => c[0]);
  for (const te of [...STEPS.map((s) => s[0]), ...GH]) {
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
  JSON.stringify({ dur: DUR, NSW, STEPS, GH, swaps: SWAPS, cues: CUES }),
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
  NSW,
  NG,
  Lpx,
  LpxG,
  Lm,
  Tper,
  AMP,
  GHOST,
  CURVE,
  STEP0,
  STEPW,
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
<title>Pendulum Lengths</title>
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
