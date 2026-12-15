// EULER'S IDENTITY IN 3D: A HELIX, ITS SHADOWS AND A CAMERA THAT FINDS THEM (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// e^(i theta) = cos theta + i sin theta, drawn as a helix in (theta, Im, Re) space: world X = A (theta' - theta), Y = sin theta' (the imaginary part),
// Z = cos theta' (the real part). The point of the helix at the "now" plane (X = 0) goes round six times in the loop (one turn in 3 s) while the helix
// slides through that plane. The cosine is the shadow of the helix on the floor (Y = -1.4), the sine its shadow on the back wall (Z = -1.4), and the
// camera moves between four poses: a 3/4 view, a view from above (the cosine), a view from the front (the sine), and a view straight down the theta
// axis (the unit circle: half a turn lands on -1, e^(i pi) + 1 = 0); then it orbits once around to the start. The build asserts the maths (the series
// of the exponential against cos + i sin, the derivative, the identity at pi, the helix at the "now" plane, the poses and the closure).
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
const TURNS = 6; // turns of the point in the loop: one every 3 s
const TH0 = Math.PI; // theta at t = 0: the film starts with the point on -1 (e^(i pi)), seen down the axis
const A = 0.55; // world units per radian along the theta axis
const theta = (t) => TH0 + (2 * Math.PI * TURNS * t) / DUR;
const helix = (th, t) => [A * (th - theta(t)), Math.sin(th), Math.cos(th)]; // (X, Y, Z) = (theta axis, Im, Re)

// ------------------------------------------------------------------ the camera: starts down the axis (the hook), three 1 s moves, one orbit back; never still
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const ezE = (x) => {
  // exponential in-out (renormalised so that it runs exactly 0..1)
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const POSES = {
  p4: [-90, 2, 7.5], // [azimuth (deg, 0 = on the +Z axis, 90 = on the +X axis), elevation (deg), distance]: along the theta axis: the unit circle, the hook
  p1: [35, 28, 13], // a 3/4 view
  p2: [0, 82, 12.5], // from above: the floor shows the cosine
  p3: [0, 2, 12.5], // from the front: the wall shows the sine
  p4r: [-90 + 360, 2, 7.5], // the axis view again, one full orbit later
};
const HOLDS = [
  ["p4", 0, 2.4],
  ["p1", 3.6, 6.6],
  ["p2", 7.6, 10.4],
  ["p3", 11.4, 14.0],
  ["p4r", 16.2, 18.0],
];
const MOVES = [
  ["p4", "p1", 2.4, 3.6, "ezE"],
  ["p1", "p2", 6.6, 7.6, "ez"],
  ["p2", "p3", 10.4, 11.4, "ezE"],
  ["p3", "p4r", 14.0, 16.2, "ez"], // the orbit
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
// the camera never stands still: a slow periodic drift on top of the eased moves (whole cycles per loop)
const TAU2 = 2 * Math.PI;
const drift = (t) => [
  6 * Math.sin((TAU2 * 2 * t) / DUR + 0.6),
  2.6 * Math.sin((TAU2 * 3 * t) / DUR + 1.9),
  1 + 0.036 * Math.sin((TAU2 * 2 * t) / DUR + 2.6), // a breathing factor on the distance
];
const cam = (t) => {
  const b = baseCam(t),
    d = drift(t);
  return [b[0] + d[0], b[1] + d[1], b[2] * d[2]];
};
const camPos = ([phi, eps, D]) => {
  const p = (phi * Math.PI) / 180,
    e = (eps * Math.PI) / 180;
  return [D * Math.cos(e) * Math.sin(p), D * Math.sin(e), D * Math.cos(e) * Math.cos(p)];
};

// ------------------------------------------------------------------ the stages of the captions and the events (the point at theta = pi, mod 2 pi)
const SWAPS = [
  [3.0, 2],
  [7.25, 3],
  [11.0, 4],
  [14.25, 5],
  [15.75, 1],
]; // [time, caption id]: the middle of each move; the orbit starts at 14.0 s and its caption 0.2 s later
const EV = [];
for (let k = 1; k < TURNS; k++)
  EV.push(((Math.PI - TH0 + 2 * Math.PI * k) * DUR) / (2 * Math.PI * TURNS)); // theta(t) = pi + 2 pi k

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. Euler: the identity, the series, the derivative, the circle
  near(Math.cos(Math.PI) + 1, 0, 1e-15, "cos(pi) + 1 = 0");
  near(Math.sin(Math.PI), 0, 1e-15, "sin(pi) = 0");
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let q = 0; q < 60; q++) {
    const th = (rnd() * 2 - 1) * 4 * Math.PI;
    // the series sum (i theta)^n / n!: real part = cos, imaginary part = sin
    let re = 0,
      im = 0,
      term = [1, 0];
    for (let n = 0; n < 60; n++) {
      re += term[0];
      im += term[1];
      term = [(-term[1] * th) / (n + 1), (term[0] * th) / (n + 1)]; // multiply by (i theta) / (n + 1)
    }
    near(re, Math.cos(th), 1e-9, "series: real part = cos");
    near(im, Math.sin(th), 1e-9, "series: imaginary part = sin");
    near(Math.hypot(Math.cos(th), Math.sin(th)), 1, 1e-12, "|e^(i theta)| = 1");
    const h = 1e-6; // d/dtheta e^(i theta) = i e^(i theta): (-sin, cos)
    near((Math.cos(th + h) - Math.cos(th - h)) / (2 * h), -Math.sin(th), 1e-6, "d cos = -sin");
    near((Math.sin(th + h) - Math.sin(th - h)) / (2 * h), Math.cos(th), 1e-6, "d sin = cos");
  }
  // 2. the helix: at the "now" plane the point is (0, sin theta, cos theta); at theta = pi it is on -1 of the real axis
  for (let q = 0; q < 40; q++) {
    const t = rnd() * DUR,
      p = helix(theta(t), t);
    near(p[0], 0, 1e-12, "the point is on the now plane");
    near(p[1], Math.sin(theta(t)), 1e-12, "Y = Im");
    near(p[2], Math.cos(theta(t)), 1e-12, "Z = Re");
  }
  for (const te of EV) {
    const p = helix(theta(te), te);
    near(p[2], -1, 1e-12, "at the event the point is on Re = -1");
    near(p[1], 0, 1e-12, "at the event the point is on Im = 0");
    if (Math.min(te, DUR - te) < 1.0) fail("an event sits too close to the seam: " + te);
  }
  near(Math.cos(theta(0)), -1, 1e-12, "the first frame is the point on -1");
  near(Math.cos(theta(DUR)), -1, 1e-12, "the last frame is the point on -1");
  // 3. the loop: whole turns, the camera is periodic, flat in the holds, and its speed is modest
  near(theta(DUR) - theta(0), 2 * Math.PI * TURNS, 1e-12, "a whole number of turns in the loop");
  const c0 = cam(0),
    c1 = cam(DUR - 1e-9);
  near(
    (((c1[0] - c0[0]) % 360) + 360) % 360 < 1e-6 || (c1[0] - c0[0]) % 360 > 360 - 1e-6 ? 0 : 1,
    0,
    1e-9,
    "the azimuth closes mod 360",
  );
  near(c1[1], c0[1], 1e-9, "the elevation closes");
  near(c1[2], c0[2], 1e-9, "the distance closes");
  for (const [p, t0, t1] of HOLDS) {
    if (t1 - t0 < 1.7) fail(`the hold at ${p} lasts only ${(t1 - t0).toFixed(2)} s`);
    for (let t = t0; t <= t1 - 1e-9; t += 0.05)
      baseCam(t).forEach((v, i) =>
        near(v, POSES[p][i], 1e-12, `the base camera is flat in the hold at ${p}`),
      );
  }
  // the drift is periodic, so the closure is exact, and the camera is never still: a speed floor over the whole loop
  let vmin = 1e9;
  for (let i = 0; i < DUR * 60; i++) {
    const a = cam(i / 60),
      b = cam((i + 1) / 60);
    const dp = ((((b[0] - a[0] + 180) % 360) + 360) % 360) - 180;
    vmin = Math.min(vmin, Math.hypot(dp, b[1] - a[1], (b[2] - a[2]) * 5));
  }
  if (vmin < 0.015) fail("the camera is nearly still somewhere: " + vmin + " deg per frame");
  let vmax = 0;
  for (let i = 1; i <= DUR * 60; i++) {
    const a = cam((i - 1) / 60),
      b = cam(i / 60);
    vmax = Math.max(
      vmax,
      Math.abs(((((b[0] - a[0] + 180) % 360) + 360) % 360) - 180),
      Math.abs(b[1] - a[1]),
      Math.abs(b[2] - a[2]) * 5,
    );
  }
  if (vmax > 8) fail("the camera moves too fast: " + vmax + " deg per frame");
  // 4. the poses look where they should: p2 from above, p3 from the front (+Z), p4 down the theta axis (+X)
  const dir = (p) => {
    const q = camPos(p),
      n = Math.hypot(...q);
    return q.map((v) => v / n);
  };
  const d2 = dir(POSES.p2),
    d3 = dir(POSES.p3),
    d4 = dir(POSES.p4);
  if (d2[1] < 0.98) fail("p2 must look from above");
  if (d3[2] < 0.99) fail("p3 must look from the front (+Z)");
  if (d4[0] > -0.99) fail("p4 must look down the theta axis from -X (so +Re points right, +Im up)");
  // 5. the captions: every swap falls inside its move (or just after the start of the orbit), on the 0.1 s grid, with room before the seam
  [0, 1, 2].forEach((k) => {
    const sw = SWAPS[k][0];
    if (!(sw >= MOVES[k][2] && sw <= MOVES[k][3])) fail(`swap ${sw} is outside move ${k}`);
  });
  if (SWAPS[4][1] !== 1) fail("the last swap must return to the first caption (the hook)");
  if (!(SWAPS[3][0] > MOVES[3][2] && SWAPS[3][0] < MOVES[3][2] + 0.5))
    fail("the orbit caption must come as the orbit starts");
  if (!(SWAPS[4][0] > MOVES[3][3] - 1.0 && SWAPS[4][0] < MOVES[3][3]))
    fail("the last caption must come as the orbit ends");
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 4 - Math.round(sw * 4)) > 1e-9) fail("swap off the 0.25 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: e^(i pi) + 1 = 0 to 1e-15; the series of e^(i theta) = cos + i sin (60 angles); d/dtheta e^(i theta) = i e^(i theta); |e^(i theta)| = 1; the helix at the now plane is (0, sin, cos), at the 5 events it is on Re = -1; 6 turns in the loop; the camera closes (azimuth mod 360, max " +
      vmax.toFixed(2) +
      " deg per frame), has a flat base in the 5 holds, never stands still (min " +
      vmin.toFixed(3) +
      " deg per frame), and the poses look from above / from the front / down the axis; swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; events at " +
      EV.map((x) => x.toFixed(1)).join(", ") +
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
const PA = [90, 330, 900, 760]; // the 3D scene
const PB = [90, 1110, 900, 150]; // the three readouts
const SC = { cx: 540, cy: 745, F: 1150 }; // the scene's centre and focal length in pixels
// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{EULER'S IDENTITY}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THE UNIT CIRCLE, UNROLLED IN TIME")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.06)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const labels = [
  lab(
    "lScene",
    540,
    366,
    700,
    24,
    it("THE POINT ") + "e^{i\\theta}" + it(" RIDES A HELIX"),
    C.blue,
  ),
  lab("lTh", 250, 1135, 260, 22, it("ANGLE ") + "\\theta", C.white),
  lab("lCos", 540, 1135, 260, 22, "\\cos\\theta" + it(": REAL PART"), C.white),
  lab("lSin", 830, 1135, 260, 22, "\\sin\\theta" + it(": IMAGINARY"), C.red),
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
    c: [it("DOWN THE AXIS: HALF A TURN IS ") + "-1", C.blue, 40],
    f: ["e^{i\\pi}=-1", 54],
    b: [it("HALF A TURN LANDS ON ") + "-1", it("SO ") + "e^{i\\pi}+1=0"],
  },
  2: {
    c: [it("THE CIRCLE UNROLLED INTO A HELIX"), C.blue, 36],
    f: ["e^{i\\theta}=\\cos\\theta+i\\sin\\theta", 50],
    b: [it("THE HELIX IS THE UNIT CIRCLE AGAINST TIME"), it("THREE AXES: RE, IM AND THE ANGLE")],
  },
  3: {
    c: [it("FROM ABOVE: THE SHADOW IS A COSINE"), C.purple, 38],
    f: ["\\cos\\theta=\\mathit{Re}", 50],
    b: [it("THE HELIX CASTS A COSINE ON THE FLOOR"), it("THAT IS THE REAL PART")],
  },
  4: {
    c: [it("FROM THE FRONT: THE SHADOW IS A SINE"), C.red, 38],
    f: ["\\sin\\theta=\\mathit{Im}", 50],
    b: [it("THE HELIX CASTS A SINE ON THE WALL"), it("THAT IS THE IMAGINARY PART")],
  },
  5: {
    c: [it("ONE HELIX, THREE VIEWS"), C.purple, 42],
    f: ["e^{i\\pi}+1=0", 54],
    b: [it("THE CAMERA ORBITS: THE SAME CURVE"), it("CIRCLE, COSINE AND SINE AT ONCE")],
  },
};
const GS = [1, 2, 3, 4, 5];
const counters = GS.map((g) => mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const BN = { x: 130, y: 1450, w: 820, h: 96 };
const banner = `<div id="banner" class="glass" style="left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px"><i class="tint" style="background:rgba(255,0,68,.10)"></i><i class="sp"></i><i class="sh"></i>${banners}</div>`;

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
  JSON.stringify({
    dur: DUR,
    SPS,
    TURNS,
    TH0,
    A,
    POSES,
    HOLDS,
    MOVES,
    EV,
    swaps: SWAPS,
    cues: CUES,
  }),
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
.ba .l1{font-size:26px;color:rgba(20,33,61,.84);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const ORB2 = [["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"]].map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, TURNS, TH0, A, POSES, HOLDS, MOVES, SWAPS, CUES, EV, PA, PB, SC };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Euler's identity in 3D (light)</title>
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
