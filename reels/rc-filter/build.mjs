// THE RC FILTER: A SQUARE WAVE LOSES ITS CORNERS (12.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// A square wave (period T, amplitude +-1) drives a first-order RC low-pass; the output is the capacitor voltage. The knob is the time constant in
// units of the period, rho = RC / T, and it holds at five values (0.02, 0.1, 0.3, 1, 3), moves between them in 0.4 s eases (in ln rho) and returns
// fast from 3 to 0.02, where the loop closes. The steady-state output is exact: a charge curve in each half period,
//   v(x) = 1 - (1 + Vp) exp(-x / rho)  for the first half (x in [0, 1/2]), the mirror image in the second half, with Vp = tanh(1 / (4 rho)).
// The page draws the waves (scrolling, one period a second), the RC circuit with the current in it, the readouts and the knob from rho(t) alone.
// The build asserts the physics: the closed form against RK4 on v' = (v_in - v) / rho run to the steady state, the half-wave antisymmetry,
// the peak Vp, the fundamental of the output against 4 / pi / sqrt(1 + (2 pi rho)^2) (so the cutoff is f_c / f_0 = 1 / (2 pi rho)), the
// integrator limit (a triangle of height 1 / (4 rho)), the closure of the loop, the stage of every caption and the length of every hold.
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
const PHI0 = 0.25; // the wave's phase at t = 0 (cycles): the edges reach the scope head at 0.25 + 0.5 k seconds, never on the seam
const SCROLL = 1; // periods a second: a whole number of periods in the loop

// ------------------------------------------------------------------ rho(t): holds, 0.4 s eases in ln rho, and a fast return to the first hold
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const RV = [0.02, 0.1, 0.3, 1.0, 3.0]; // the five values; the first one holds through the loop point
const HOLDS = [
  [RV[1], 1.3, 3.1],
  [RV[2], 3.5, 5.3],
  [RV[3], 5.7, 7.5],
  [RV[4], 7.9, 9.7],
]; // [rho, start, end]
const MOVES = [
  [RV[0], RV[1], 0.9, 1.3],
  [RV[1], RV[2], 3.1, 3.5],
  [RV[2], RV[3], 5.3, 5.7],
  [RV[3], RV[4], 7.5, 7.9],
  [RV[4], RV[0], 9.7, 11.1], // the fast return
]; // [from, to, t0, t1]
const rho = (t) => {
  const x = ((t % DUR) + DUR) % DUR;
  for (const [a, b, t0, t1] of MOVES)
    if (x >= t0 && x < t1)
      return Math.exp(Math.log(a) + (Math.log(b) - Math.log(a)) * ez((x - t0) / (t1 - t0)));
  for (const [v, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return v;
  return RV[0];
};
const RT = new Array(NN + 1);
for (let i = 0; i <= NN; i++) RT[i] = Math.round(rho(i / SPS) * 1e12) / 1e12;
RT[NN] = RT[0];
const Rt = (t) => {
  const f = (((t % DUR) + DUR) % DUR) * SPS,
    i = Math.min(NN - 1, Math.floor(f));
  return RT[i] + (RT[i + 1] - RT[i]) * (f - i);
};

// ------------------------------------------------------------------ the physics: steady-state RC response to a square wave of period 1
const Vp = (r) => Math.tanh(1 / (4 * r));
const wave = (r, th) => {
  const x = th - Math.floor(th),
    v = Vp(r);
  return x < 0.5 ? 1 - (1 + v) * Math.exp(-x / r) : -1 + (1 + v) * Math.exp(-(x - 0.5) / r);
};

// ------------------------------------------------------------------ the stages of the captions (by time)
const SWAPS = [
  [1.1, 2],
  [3.3, 3],
  [5.5, 4],
  [7.7, 5],
  [9.8, 6],
  [10.9, 1],
]; // [time, caption id]: the middle of each move; the return starts at 9.7 s and its caption follows 0.1 s later
const EDGES = [];
for (let k = 0; k < 24; k++) EDGES.push(0.25 + 0.5 * k); // the instants an edge of the input reaches the scope head

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the profile and the loop
  near(Rt(0), RV[0], 1e-12, "rho starts at the first hold");
  near(Rt(DUR), Rt(0), 1e-12, "rho is continuous across the seam");
  if (Math.abs(RT[1] - RT[0]) * SPS > 1e-9 || Math.abs(RT[NN] - RT[NN - 1]) * SPS > 1e-9)
    fail("rho must be flat at the loop point");
  near(
    DUR * SCROLL,
    Math.round(DUR * SCROLL),
    1e-12,
    "a whole number of scroll periods in the loop",
  );
  for (const [v, t0, t1] of HOLDS) {
    if (t1 - t0 < 1.5) fail(`the hold at rho = ${v} lasts only ${(t1 - t0).toFixed(2)} s`);
    for (let i = Math.round(t0 * SPS); i <= Math.round(t1 * SPS); i++)
      if (Math.abs(RT[i] - v) > 1e-12) fail(`rho is not flat at ${v} (t = ${i / SPS})`);
  }
  for (const [a, b, t0, t1] of MOVES) {
    let prev = a;
    for (let i = Math.round(t0 * SPS); i <= Math.round(t1 * SPS); i++) {
      const d = (RT[i] - prev) * Math.sign(b - a);
      if (d < -1e-12) fail("a move is not monotonic at t = " + i / SPS);
      prev = RT[i];
    }
  }
  // 2. the closed form against RK4 on v' = (v_in - v) / rho, run to the steady state (the input is constant on each half period)
  const rk4 = (r, vin, v0, h0, n) => {
    let v = v0;
    const h = h0 / n;
    const f = (x) => (vin - x) / r;
    for (let i = 0; i < n; i++) {
      const k1 = f(v),
        k2 = f(v + (h / 2) * k1),
        k3 = f(v + (h / 2) * k2),
        k4 = f(v + h * k3);
      v += (h / 6) * (k1 + 2 * k2 + 2 * k3 + k4);
    }
    return v;
  };
  let seed = 5;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const rs = [
    ...RV,
    ...Array.from({ length: 40 }, () =>
      Math.exp(Math.log(0.01) + rnd() * (Math.log(5) - Math.log(0.01))),
    ),
  ];
  for (const r of rs) {
    let v = 0;
    for (let p = 0; p < 400; p++) {
      v = rk4(r, 1, v, 0.5, 400);
      v = rk4(r, -1, v, 0.5, 400);
    }
    // v is now the value at the end of a period (= the start of a period, x = 0)
    near(v, wave(r, 0), 1e-6, `v(0) at rho = ${r}`);
    let u = v;
    for (let i = 1; i <= 100; i++) {
      u = rk4(r, 1, u, 0.005, 20);
      near(u, wave(r, 0.005 * i), 1e-6, `v(x) at rho = ${r}, x = ${0.005 * i}`);
    }
    for (let i = 0; i <= 200; i++)
      near(wave(r, i / 200 + 0.5), -wave(r, i / 200), 1e-12, "half-wave antisymmetry");
    let mx = 0;
    for (let i = 0; i < 2000; i++) mx = Math.max(mx, wave(r, i / 2000));
    near(mx, Vp(r), 1e-3, `peak at rho = ${r}`);
    // the fundamental of the output: 4 / pi / sqrt(1 + (2 pi rho)^2) times the input's, from a numeric Fourier integral
    let a = 0,
      b = 0;
    const NF = 4000;
    for (let i = 0; i < NF; i++) {
      const th = (i + 0.5) / NF;
      a += (wave(r, th) * Math.sin(2 * Math.PI * th)) / NF;
      b += (wave(r, th) * Math.cos(2 * Math.PI * th)) / NF;
    }
    near(
      2 * Math.hypot(a, b),
      4 / Math.PI / Math.sqrt(1 + (2 * Math.PI * r) ** 2),
      2e-3,
      `fundamental at rho = ${r}`,
    );
  }
  // 3. the limits: no filter (rho small) and the integrator (rho large: a triangle of height 1 / (4 rho))
  near(wave(0.02, 0.25), 1, 1e-4, "rho = 0.02: the flat top reaches the input");
  near(Vp(0.02), 1, 1e-6, "rho = 0.02: the swing is the full input swing");
  for (const r of [3, 10])
    for (let i = 0; i <= 100; i++)
      near(wave(r, i / 200), i / 200 / r - 1 / (4 * r), 0.2 * Vp(r) + 1e-3, `rho = ${r}: triangle`);
  near(Vp(3), 0.08, 0.04, "the swing at rho = 3 is about 8 %");
  // 4. the captions: every swap falls inside its move, on the 0.1 s grid, with room before the seam
  const inMove = (t, k) => t >= MOVES[k][2] && t <= MOVES[k][3];
  [0, 1, 2, 3].forEach((k) => {
    const sw = SWAPS[k][0];
    if (!inMove(sw, k)) fail(`swap ${sw} is outside move ${k}`);
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  });
  if (!(Rt(SWAPS[4][0]) < RV[4] && Rt(SWAPS[4][0]) > 1.5))
    fail("the return caption must come as rho leaves 3: rho = " + Rt(SWAPS[4][0]));
  if (!(Rt(SWAPS[5][0]) < 0.06))
    fail("the last caption must come as rho reaches the first hold: rho = " + Rt(SWAPS[5][0]));
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  // 5. the scope-head edges: every edge is a transition of the input at the head, none near the seam
  for (const te of EDGES) {
    const q = (te * SCROLL + PHI0) * 2;
    near(
      Math.abs(q - Math.round(q)),
      0,
      1e-9,
      "an edge instant is a transition of the input at t = " + te,
    );
    if (Math.min(te, DUR - te) < 0.2) fail("an edge sits too close to the seam: " + te);
  }
  console.log(
    "maths ok: the loop closes (rho 0.02 -> 0.1 -> 0.3 -> 1 -> 3, fast return, flat at the seam; 12 scroll periods); the closed form v(x) = 1 - (1 + Vp) e^(-x/rho) with Vp = tanh(1/(4 rho)) equals RK4 on v' = (v_in - v)/rho run to the steady state (45 time constants incl. the five holds), antisymmetric, peak Vp, fundamental 4/pi/sqrt(1 + (2 pi rho)^2) (cutoff f_c/f_0 = 1/(2 pi rho)); integrator limit at rho = 3 (swing " +
      (100 * Vp(3)).toFixed(1) +
      " %); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; holds " +
      HOLDS.map((h) => (h[2] - h[1]).toFixed(1)).join(" / ") +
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
const PA = [90, 330, 900, 520]; // the circuit and the readouts
const PB = [90, 872, 900, 388]; // the waves
const PL = { x0: 150, x1: 870, y0: 1085, ys: 105 }; // the scope: the time axis starts at x0, the head is at x1, v = 0 on y0, 2 periods across
const CK = { x0: 130, y: 470, nx: 390, xo: 450, g: 760, sy: 610 }; // the circuit: wire height, the node, the output terminal, ground, the source
// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE RC FILTER}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("A SQUARE WAVE LOSES ITS CORNERS")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const labels = [
  lab("lPlane", 290, 366, 360, 24, it("THE RC LOW-PASS FILTER"), C.blue),
  lab("lK", 650, 400, 300, 22, it("TIME CONSTANT ") + "\\tau/T", C.white),
  lab("lZ", 650, 520, 300, 22, it("CUTOFF ") + "f_{c}/f_{0}", C.white),
  lab("lM", 650, 640, 300, 22, it("OUTPUT SWING"), C.white),
  lab("lStep", 540, 904, 700, 24, it("THE INPUT AND THE OUTPUT, SIDE BY SIDE"), C.purple),
  lab("lVi", 330, 1240, 200, 24, "v_{i}", C.purple),
  lab("lVo", 540, 1240, 200, 24, "v_{o}", C.blue),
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
    c: [it("NO FILTERING: THE OUTPUT FOLLOWS"), C.red, 40],
    f: ["\\tau\\ll T\\;\\Rightarrow\\;v_{o}\\approx v_{i}", 50],
    b: [it("THE CAPACITOR CHARGES IN NO TIME"), it("ONLY THE EDGES ARE ROUNDED")],
  },
  2: {
    c: [it("TAU = 0.1 T: ROUNDED CORNERS"), C.blue, 40],
    f: ["v_{C}=V\\left(1-e^{-t/\\tau}\\right)", 48],
    b: [it("EACH EDGE IS A CHARGE CURVE"), it("THE CAPACITOR CAN NOT JUMP")],
  },
  3: {
    c: [it("TAU = 0.3 T: IT NEVER FINISHES CHARGING"), C.purple, 36],
    f: ["\\tau=RC", 50],
    b: [it("THE INPUT SWITCHES BEFORE IT IS FULL"), it("THE FLAT TOPS ARE GONE")],
  },
  4: {
    c: [it("TAU = T: THE SWING IS SMALL"), C.red, 40],
    f: ["\\dfrac{f_{c}}{f_{0}}=\\dfrac{1}{2\\pi\\tau/T}", 40],
    b: [it("THE CUTOFF IS BELOW THE SQUARE WAVE"), it("ONLY THE FUNDAMENTAL SURVIVES")],
  },
  5: {
    c: [it("TAU = 3 T: A TRIANGLE, 8 \\% SWING"), C.blue, 40],
    f: ["v_{o}\\approx\\dfrac{1}{RC}\\int v_{i}\\,dt", 42],
    b: [it("THE RC STAGE NOW INTEGRATES"), it("A SQUARE WAVE BECOMES A TRIANGLE")],
  },
  6: {
    c: [it("LESS RC: THE CORNERS COME BACK"), C.purple, 42],
    f: ["\\tau\\downarrow\\;\\Rightarrow\\;f_{c}\\uparrow", 50],
    b: [it("THE CAPACITOR CATCHES UP AGAIN"), it("AND THE LOOP STARTS AGAIN")],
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
  JSON.stringify({ dur: DUR, SPS, PHI0, SCROLL, RT, swaps: SWAPS, cues: CUES }),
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
const CFG = { DUR, SPS, PHI0, SCROLL, RT, SWAPS, CUES, PA, PB, PL, CK, RV };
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
