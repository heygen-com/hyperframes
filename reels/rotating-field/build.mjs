// THE ROTATING MAGNETIC FIELD: THREE PULSATING COILS, ONE SPINNING ARROW (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// Three coils sit 120 degrees apart (axes at 90, 210 and 330 degrees). Each carries a sinusoidal current i_k = sin(w t + psi - phi_k), with the phase lags
// phi = (0, 120, 240) degrees, so each coil alone only pulsates along its own axis. The field is the vector sum B = sum_k i_k u_k, and the sum turns
// out to be ONE arrow of constant length 3/2 that spins at w. Swapping the lags of two phases (the lag of b goes 120 -> 240 degrees, the lag of c
// 240 -> 120, by a sine ease) first squashes the arrow's circle into a line (the field only pulsates, its length goes through 0) and then lets it spin
// the other way: this is how a three-phase motor is reversed. The camera moves between four poses (wide, the motor, the arrow tip, the scope of the
// three currents) by sine and exponential eases and never stands still (a drift and a breath on top of the holds). The build asserts the maths.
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
const CYC = 9; // periods of the current in the loop: one every 2 s
const OMEGA = (2 * Math.PI * CYC) / DUR;
const PSI = Math.PI / 2; // the phase at t = 0: the arrow starts pointing up
const AX = [(90 * Math.PI) / 180, (210 * Math.PI) / 180, (330 * Math.PI) / 180]; // the axes of the three coils
const D2R = Math.PI / 180;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1

// ------------------------------------------------------------------ the phase lags: swapped twice (forward, reversed, forward again)
const SW1 = [5.6, 7.0],
  SW2 = [12.8, 14.2];
const swapAmt = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  return ez((x - SW1[0]) / (SW1[1] - SW1[0])) - ez((x - SW2[0]) / (SW2[1] - SW2[0]));
}; // 0 = a b c (forward), 1 = a c b (reversed)
const phiB = (t) => (120 + 120 * swapAmt(t)) * D2R;
const phiC = (t) => (240 - 120 * swapAmt(t)) * D2R;
const cur = (t) => {
  const a = OMEGA * t + PSI;
  return [Math.sin(a), Math.sin(a - phiB(t)), Math.sin(a - phiC(t))];
};
const field = (t) => {
  const i = cur(t);
  let bx = 0,
    by = 0;
  for (let k = 0; k < 3; k++) {
    bx += i[k] * Math.cos(AX[k]);
    by += i[k] * Math.sin(AX[k]);
  }
  return [bx, by]; // standard orientation: y up
};

// ------------------------------------------------------------------ the camera: four poses, never still
const POSES = {
  wide: [540, 650, 1.05], // [centre x, centre y (canvas px), zoom]: the motor and the scope, both in view
  zoom: [540, 570, 1.4], // the motor
  tip: [540, 570, 1.6], // the arrow tip, its trail and the three pulses added head to tail
  scope: [540, 700, 1.2], // the three currents, with the motor still in view
};
const HOLDS = [
  ["wide", 0, 1.6],
  ["zoom", 2.8, 5.0],
  ["tip", 6.2, 8.2],
  ["scope", 9.4, 11.4],
  ["zoom", 12.6, 14.6],
  ["wide", 15.8, 18.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "zoom", 1.6, 2.8, "ez"],
  ["zoom", "tip", 5.0, 6.2, "ezE"],
  ["tip", "scope", 8.2, 9.4, "ez"],
  ["scope", "zoom", 11.4, 12.6, "ezE"],
  ["zoom", "wide", 14.6, 15.8, "ez"],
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
const TAU2 = 2 * Math.PI;
const DRIFT = { ax: 14, fx: 2, px: 0.6, ay: 10, fy: 3, py: 1.9, az: 0.03, fz: 2, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages of the captions (by time)
const SWAPS = [
  [2.0, 2],
  [5.6, 3],
  [8.6, 4],
  [12.8, 5],
  [16.0, 1],
]; // [time, caption id]: 2 as the camera goes to the motor, 3 as the swap starts, 4 once it spins backwards, 5 as it swaps back, 1 when the loop is home

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 9;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  // 1. balanced forward (before the first swap, after the second): |B| = 3/2 and the angle is w t + psi - 90 degrees + 90 (the arrow turns at +w)
  const forward = [];
  for (let q = 0; q < 60; q++) forward.push(rnd() * 5.2, 14.4 + rnd() * 3.6);
  for (const t of forward) {
    const [bx, by] = field(t);
    near(Math.hypot(bx, by), 1.5, 1e-12, "|B| = 3/2 at t = " + t);
    const ang = Math.atan2(by, bx);
    const want = OMEGA * t + PSI - Math.PI / 2 + AX[0];
    near(Math.cos(ang - want), 1, 1e-12, "the angle of B is w t + psi at t = " + t);
    const i = cur(t);
    near(i[0] + i[1] + i[2], 0, 1e-12, "the three currents add to zero");
  }
  // 2. reversed (between the swaps): |B| = 3/2 again and the arrow turns at -w
  for (let q = 0; q < 60; q++) {
    const t = 7.2 + rnd() * 5.4;
    const [bx, by] = field(t);
    near(Math.hypot(bx, by), 1.5, 1e-12, "|B| = 3/2 reversed at t = " + t);
    const h = 1e-5;
    const a1 = Math.atan2(field(t + h)[1], field(t + h)[0]),
      a0 = Math.atan2(field(t - h)[1], field(t - h)[0]);
    let d = a1 - a0;
    d = ((((d + Math.PI) % TAU2) + TAU2) % TAU2) - Math.PI;
    near(d / (2 * h), -OMEGA, 1e-6, "the arrow turns at -w at t = " + t);
  }
  // 3. at the middle of a swap the two lags are equal (180 degrees) and the field only pulsates along the axis of coil a: its length goes through 0
  const tm = (SW1[0] + SW1[1]) / 2;
  near(phiB(tm), Math.PI, 1e-12, "lag of b at the middle of the swap");
  near(phiC(tm), Math.PI, 1e-12, "lag of c at the middle of the swap");
  // the path of the tip over one second around the middle of the swap is a thin ellipse (minor / major axis from the covariance of the path)
  const pts = [];
  for (let i = 0; i < 400; i++) pts.push(field(tm - 0.5 + i / 400));
  const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length,
    my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  let sxx = 0,
    syy = 0,
    sxy = 0;
  for (const p of pts) {
    sxx += (p[0] - mx) ** 2;
    syy += (p[1] - my) ** 2;
    sxy += (p[0] - mx) * (p[1] - my);
  }
  const tr = sxx + syy,
    dt = sxx * syy - sxy * sxy;
  const l1 = tr / 2 + Math.sqrt((tr * tr) / 4 - dt),
    l2 = tr / 2 - Math.sqrt((tr * tr) / 4 - dt);
  const flat = Math.sqrt(l2 / l1);
  if (!(flat < 0.3))
    fail("in the middle of a swap the tip path must be a thin ellipse: minor/major " + flat);
  // the lags frozen at 180 degrees: B(t) = (i_a - i_b) u_a, so it is a line (the check on the frozen lags)
  for (let q = 0; q < 40; q++) {
    const a = rnd() * TAU2;
    const ia = Math.sin(a),
      ib = Math.sin(a - Math.PI),
      ic = Math.sin(a - Math.PI);
    let bx = 0,
      by = 0;
    [ia, ib, ic].forEach((v, k) => {
      bx += v * Math.cos(AX[k]);
      by += v * Math.sin(AX[k]);
    });
    near(bx, 0, 1e-12, "frozen at 180 degrees the field has no x component");
    near(by, 2 * ia, 1e-12, "frozen at 180 degrees the field is 2 sin along a");
  }
  // 4. the loop: the state is periodic in DUR (whole periods of the current, the lags return), the camera closes with the same value and slope
  near(OMEGA * DUR, TAU2 * CYC, 1e-12, "a whole number of periods in the loop");
  near(swapAmt(0), 0, 1e-12, "forward at the start");
  near(swapAmt(DUR), 0, 1e-12, "forward at the end");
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
    if (t1 - t0 < 1.5 && !(t0 === 0 || t1 === DUR))
      fail(`the hold at ${p} lasts only ${t1 - t0} s`);
    for (let t = t0; t <= t1 - 1e-9; t += 0.05)
      baseCam(t).forEach((v, i) =>
        near(v, POSES[p][i], 1e-12, `the base camera is flat in the hold at ${p}`),
      );
  }
  // the camera never stands still, and never moves too fast (pixels a frame at the scene scale)
  let vmin = 1e9,
    vmax = 0;
  for (let i = 0; i < DUR * 60; i++) {
    const a = cam(i / 60),
      b = cam((i + 1) / 60);
    const v = Math.hypot((b[0] - a[0]) * 1, (b[1] - a[1]) * 1, (b[2] / a[2] - 1) * 300);
    vmin = Math.min(vmin, v);
    vmax = Math.max(vmax, v);
  }
  if (!(vmin > 0.05)) fail("the camera is nearly still somewhere: " + vmin + " px per frame");
  if (!(vmax < 30)) fail("the camera moves too fast: " + vmax + " px per frame");
  // 5. the captions: 2 and 3 come as camera moves / the swap start, on the 0.1 s grid, with room before the seam, the last one returns to the first
  const inMove = (t) => MOVES.some((m) => t >= m[2] - 0.01 && t <= m[3] + 0.01);
  if (!inMove(SWAPS[0][0])) fail("caption 2 must come inside a camera move");
  if (Math.abs(SWAPS[1][0] - SW1[0]) > 1e-9) fail("caption 3 must come as the first swap starts");
  if (!(SWAPS[2][0] > SW1[1] && SWAPS[2][0] < SW2[0]))
    fail("caption 4 must come once the arrow is reversed");
  if (Math.abs(SWAPS[3][0] - SW2[0]) > 1e-9) fail("caption 5 must come as the second swap starts");
  if (SWAPS[4][1] !== 1) fail("the last swap must return to the first caption");
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: balanced three-phase currents add to zero and the field is ONE arrow of length 3/2 turning at +w (120 random instants) and at -w when two lags are swapped (60); in the middle of a swap (both lags 180 degrees) the field only pulsates along coil a, 2 cos(w t), so the circle of the tip is squashed into a thin ellipse (minor/major " +
      flat.toFixed(2) +
      "); 9 periods in the loop, the lags return, the camera closes (value and slope), flat base in the holds, never slower than " +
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
const MC = [540, 570]; // the centre of the motor in the world
const RS = 190; // radius of the stator ring
const ARW = 100; // pixels per unit of current / field
const SCOPE = { y: 930, amp: 48, nowx: 760, pxs: 240 }; // the scrolling scope of the three currents
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE ROTATING FIELD}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THREE PULSATING COILS, ONE SPINNING ARROW")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lB", 240, 1138, 290, 24, it("FIELD LENGTH ") + "|\\vec B|", C.white),
  lab("lPB", 540, 1138, 290, 24, it("LAG OF ") + "b:\\ \\varphi_b", C.white),
  lab("lPC", 840, 1138, 290, 24, it("LAG OF ") + "c:\\ \\varphi_c", C.white),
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
    c: [it("THREE COILS, THREE CURRENTS"), C.red, 40],
    f: ["i_k=\\cos(\\omega t-\\varphi_k)", 52],
    b: [
      it("EACH COIL ONLY PULSATES ALONG ITS AXIS"),
      it("THE LAGS ARE ") + "0^{\\circ},120^{\\circ},240^{\\circ}",
    ],
  },
  2: {
    c: [it("THE SUM IS ONE SPINNING ARROW"), C.blue, 40],
    f: ["\\vec B=\\sum_k i_k\\,\\vec u_k,\\ |\\vec B|=\\tfrac{3}{2}", 46],
    b: [
      it("THE THREE PULSES ADD HEAD TO TAIL"),
      it("ONE ARROW OF CONSTANT LENGTH ") + "\\tfrac{3}{2}",
    ],
  },
  3: {
    c: [it("SWAP TWO PHASES: IT FLATTENS"), C.purple, 40],
    f: ["\\varphi_b\\leftrightarrow\\varphi_c", 52],
    b: [it("HALFWAY THE FIELD ONLY PULSATES"), it("THE CIRCLE SQUASHES INTO A LINE")],
  },
  4: {
    c: [it("IT SPINS THE OTHER WAY"), C.red, 40],
    f: ["\\omega\\to-\\omega", 56],
    b: [it("THE ARROW IS BACK AT LENGTH ") + "\\tfrac{3}{2}", it("BUT NOW IT TURNS CLOCKWISE")],
  },
  5: {
    c: [it("SWAP BACK: THE MOTOR REVERSES"), C.blue, 40],
    f: ["\\varphi_b=120^{\\circ},\\ \\varphi_c=240^{\\circ}", 46],
    b: [it("THE LAGS ARE HOME AGAIN"), it("IT TURNS COUNTER-CLOCKWISE")],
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

// ------------------------------------------------------------------ the music-box notes: the arrow crosses the right-hand horizontal (angle 0) or the left one (angle pi)
const EDGES = [];
{
  const N = Math.round(DUR * SPS);
  let prev = null;
  for (let i = 0; i <= N; i++) {
    const t = i / SPS;
    const [bx, by] = field(t);
    const s = by; // crossing of the horizontal axis
    if (prev !== null && prev * s < 0 && Math.hypot(bx, by) > 0.9) {
      const r = prev / (prev - s);
      const te = (i - 1 + r) / SPS;
      EDGES.push([Math.round(te * 1000) / 1000, bx > 0 ? 1 : 0]);
    }
    prev = s;
  }
  // keep the notes off the seam and off the bells (0.25 s), and not closer to each other than 0.4 s
  const bells = CUES.map((c) => c[0]);
  const keep = [];
  for (const e of EDGES) {
    if (e[0] < 0.25 || e[0] > DUR - 0.25) continue;
    if (bells.some((b) => Math.abs(b - e[0]) < 0.25)) continue;
    if (keep.length && e[0] - keep[keep.length - 1][0] < 0.4) continue;
    keep.push(e);
  }
  EDGES.length = 0;
  EDGES.push(...keep);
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
console.log("music-box notes at the horizontal crossings: " + EDGES.length);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, OMEGA, PSI, SW1, SW2, EDGES, swaps: SWAPS, cues: CUES }),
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
  OMEGA,
  PSI,
  AX,
  SW1,
  SW2,
  POSES,
  HOLDS,
  MOVES,
  DRIFT,
  SWAPS,
  CUES,
  PA,
  PB,
  MC,
  RS,
  ARW,
  SCOPE,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>The Rotating Field</title>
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
