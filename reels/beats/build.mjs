// BEATS: TWO ALMOST EQUAL SPINNING ARROWS, ONE BREATHING SUM (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// A red arrow turns at f1 = 1 rev/s; a blue arrow turns a little faster, so its angle is a1 + theta(t) where theta is the relative phase, growing at
// 2 pi (f2 - f1). The two arrows (and their vertical shadows, the two waves) add up exactly to 2 cos(theta/2) cos(a1 + theta/2): a fast wave inside a slow
// envelope 2 |cos(theta/2)|, one swell per 2 pi of theta, the BEAT. The frequency gap is small, then larger (faster beats), then small again; the whole
// profile is a smooth function whose integral is a whole number M of beats, so the loop closes. The camera moves between four poses by sine and
// exponential eases and never stands still. The build asserts the maths.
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
const CYC = 18; // revolutions of the red arrow in the loop: 1 rev/s
const OMEGA = (TAU2 * CYC) / DUR;
const PSI = Math.PI / 2; // both arrows start pointing up
const MBEATS = 10; // beats in the loop
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1

// ------------------------------------------------------------------ the frequency gap: level 1, then 2.5 times larger, then 1 again
const UP = [6.4, 1.6],
  DOWN = [11.6, 1.6]; // [start, length] of the two eased changes
const LEVEL = 2.5;
const prof = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  return 1 + (LEVEL - 1) * (ez((x - UP[0]) / UP[1]) - ez((x - DOWN[0]) / DOWN[1]));
}; // the relative frequency in units of its base value
const Iez = (u) => (u <= 0 ? 0 : u >= 1 ? u - 0.5 : (u - Math.sin(Math.PI * u) / Math.PI) / 2); // integral of ez from 0 to u
const profInt = (x) =>
  x + (LEVEL - 1) * (UP[1] * Iez((x - UP[0]) / UP[1]) - DOWN[1] * Iez((x - DOWN[0]) / DOWN[1])); // integral of prof from 0 to x, x in [0, DUR]
const DBASE = (TAU2 * MBEATS) / profInt(DUR); // the base relative angular frequency (rad/s)
const theta = (t) => DBASE * profInt(((t % DUR) + DUR) % DUR);
const fBeat = (t) => (DBASE * prof(t)) / TAU2; // f2 - f1 in rev/s
const ang1 = (t) => OMEGA * t + PSI;
const ang2 = (t) => OMEGA * t + PSI + theta(t);
const sumVec = (t) => [
  Math.cos(ang1(t)) + Math.cos(ang2(t)),
  Math.sin(ang1(t)) + Math.sin(ang2(t)),
]; // y up
const env = (t) => 2 * Math.cos(theta(t) / 2);

// ------------------------------------------------------------------ the camera: four poses, never still
const POSES = {
  wide: [540, 663, 1.1], // [centre x, centre y (canvas px)], zoom: the arrows and the waves, both in view
  phasor: [540, 540, 1.5],
  scope: [610, 672, 1.12], // the waves, with the arrows still in view
};
const HOLDS = [
  ["wide", 0, 1.6],
  ["phasor", 2.8, 6.0],
  ["scope", 7.2, 10.4],
  ["phasor", 11.6, 14.6],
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
  ["wide", "phasor", 1.6, 2.8, "ez"],
  ["phasor", "scope", 6.0, 7.2, "ezE"],
  ["scope", "phasor", 10.4, 11.6, "ez"],
  ["phasor", "wide", 14.6, 15.8, "ezE"],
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

// ------------------------------------------------------------------ the stages of the captions (by time)
const SWAPS = [
  [2.0, 2],
  [7.0, 3],
  [11.6, 4],
  [16.0, 1],
]; // [time, caption id]: 2 as the camera goes to the arrows, 3 as the gap widens, 4 as it narrows, 1 once the loop is home

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 11;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  // 1. the sum of the two arrows (and of the two waves) is 2 cos(theta/2) times a wave at the mean phase, at random instants
  for (let q = 0; q < 200; q++) {
    const t = rnd() * DUR;
    const [sx, sy] = sumVec(t);
    near(Math.hypot(sx, sy), Math.abs(env(t)), 1e-12, "|sum| = 2|cos(theta/2)| at t = " + t);
    near(
      sy,
      env(t) * Math.sin(ang1(t) + theta(t) / 2),
      1e-12,
      "the sum wave is the envelope times the mean-phase wave at t = " + t,
    );
    near(
      sx,
      env(t) * Math.cos(ang1(t) + theta(t) / 2),
      1e-12,
      "the sum arrow is the envelope times the mean-phase direction at t = " + t,
    );
  }
  // 2. theta is the integral of the gap: numerical derivative against the profile, and a whole number of beats in the loop
  for (let q = 0; q < 100; q++) {
    const t = 0.05 + rnd() * (DUR - 0.1),
      h = 1e-5;
    near(
      (theta(t + h) - theta(t - h)) / (2 * h),
      DBASE * prof(t),
      1e-6,
      "theta' = the gap at t = " + t,
    );
  }
  near(theta(DUR - 1e-12), TAU2 * MBEATS, 1e-9, "a whole number of beats in the loop");
  near(theta(0), 0, 1e-12, "theta starts at zero");
  near(OMEGA * DUR, TAU2 * CYC, 1e-12, "a whole number of turns of the red arrow in the loop");
  // 3. the beat rates of the three stages: slow, fast (2.5 times), slow again, always positive
  const f0 = fBeat(3),
    f1 = fBeat(9.5),
    f2 = fBeat(15);
  near(f1 / f0, LEVEL, 1e-9, "the fast stage is 2.5 times the slow one");
  near(f2, f0, 1e-9, "the gap returns to the slow value");
  for (let i = 0; i < DUR * 60; i++)
    if (!(fBeat(i / 60) > 0.3 && fBeat(i / 60) < 1.1))
      fail("the beat rate leaves 0.3..1.1 at " + i / 60);
  // 4. the loop: same state at both ends, camera same value and slope
  near(prof(0), prof(DUR), 1e-12, "the profile closes");
  const e0 = env(0),
    e1 = env(DUR);
  near(e0, e1, 1e-9, "the envelope closes");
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
  // 5. the captions
  const inMove = (t) => MOVES.some((m) => t >= m[2] - 0.01 && t <= m[3] + 0.01);
  if (!inMove(SWAPS[0][0])) fail("caption 2 must come inside a camera move");
  if (!(SWAPS[1][0] >= UP[0] && SWAPS[1][0] <= UP[0] + UP[1]))
    fail("caption 3 must come while the gap widens");
  if (!(SWAPS[2][0] >= DOWN[0] && SWAPS[2][0] <= DOWN[0] + DOWN[1]))
    fail("caption 4 must come while the gap narrows");
  if (SWAPS[3][1] !== 1) fail("the last swap must return to the first caption");
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: the two arrows add up to 2 cos(theta/2) at the mean phase, |sum| = 2|cos(theta/2)| (200 random instants); theta' is the gap (100 instants), " +
      MBEATS +
      " whole beats in the loop; beat rate " +
      f0.toFixed(3) +
      " -> " +
      f1.toFixed(3) +
      " -> " +
      f2.toFixed(3) +
      " per s; 18 turns of the red arrow; the camera closes (value and slope), flat base in the holds, never slower than " +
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
const MC = [540, 540]; // the centre of the arrow diagram in the world
const ARW = 100; // pixels per unit of length
const SCOPE = { y: 900, amp: 36, nowx: 760, pxs: 200 }; // the scrolling waves, 2 units = 72 px
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{WHAT ARE BEATS?}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("TWO NEAR-EQUAL TURNS, ONE BREATHING SUM")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lA", 240, 1138, 290, 24, it("RED: ") + "f_1", C.white),
  lab("lBq", 540, 1138, 290, 24, it("BLUE: ") + "f_2", C.white),
  lab("lG", 840, 1138, 290, 24, it("BEAT: ") + "f_b=f_2-f_1", C.white),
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
    c: [it("TWO ARROWS, ALMOST THE SAME SPEED"), C.red, 40],
    f: ["f_2\\approx f_1", 56],
    b: [it("THE RED ONE TURNS AT 1 REV PER SECOND"), it("THE BLUE ONE IS JUST A BIT FASTER")],
  },
  2: {
    c: [it("THEIR SUM BREATHES: BEATS"), C.blue, 40],
    f: ["|\\vec x_1+\\vec x_2|=2\\left|\\cos\\dfrac{\\theta}{2}\\right|", 44],
    b: [it("ALIGNED THEY ADD, OPPOSED THEY CANCEL"), it("ONE SWELL PER FULL LAP OF ") + "\\theta"],
  },
  3: {
    c: [it("FARTHER APART: FASTER BEATS"), C.purple, 40],
    f: ["f_b=|f_2-f_1|\\uparrow", 52],
    b: [it("THE BLUE ARROW GAINS SPEED"), it("THE SWELLS COME MORE OFTEN")],
  },
  4: {
    c: [it("CLOSER AGAIN: SLOWER BEATS"), C.red, 40],
    f: ["f_b\\downarrow", 56],
    b: [it("THE GAP SHRINKS AGAIN"), it("ONE SLOW SWELL AT A TIME")],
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

// ------------------------------------------------------------------ the music-box notes: at every node of the envelope (the sum passes through zero: theta = pi mod 2 pi)
const EDGES = [];
{
  const N = Math.round(DUR * SPS);
  let prev = null,
    cnt = 0;
  const all = [];
  for (let i = 0; i <= N; i++) {
    const t = i / SPS;
    const s = env(t);
    if (prev !== null && prev * s < 0) {
      const r = prev / (prev - s);
      all.push((i - 1 + r) / SPS);
    }
    prev = s;
  }
  const bells = CUES.map((c) => c[0]);
  for (const te of all) {
    if (te < 0.25 || te > DUR - 0.25) continue;
    if (bells.some((b) => Math.abs(b - te) < 0.25)) continue;
    EDGES.push([Math.round(te * 1000) / 1000, cnt++ % 2]);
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
console.log(
  "music-box notes at the nodes of the envelope: " + EDGES.length + " (of " + MBEATS + " nodes)",
);

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, MBEATS, UP, DOWN, LEVEL, EDGES, swaps: SWAPS, cues: CUES }),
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
  DBASE,
  UP,
  DOWN,
  LEVEL,
  MBEATS,
  POSES,
  HOLDS,
  MOVES,
  DRIFT,
  SWAPS,
  CUES,
  PA,
  PB,
  MC,
  ARW,
  SCOPE,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>What Are Beats</title>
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
