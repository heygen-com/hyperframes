// MAXIMUM POWER TRANSFER (24.4 s).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// A source with an internal resistance Rs feeds a load RL. The page draws the circuit, the power that reaches the load as RL changes,
// where the power goes (wasted in the source or delivered) and the efficiency, all from RL(t). The build asserts the maths: the maximum of
// P = V^2 RL / (Rs + RL)^2 is at RL = Rs, it equals V^2 / (4 Rs), the efficiency there is 50 %, the slope is positive below and negative
// above, and the power drawn from the source is the sum of what is wasted and what is delivered.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 24.4;

// ------------------------------------------------------------------ timeline constants (shared with anim.js and the sound)
const T = {
  rewind0: 1.6,
  st: [2.4, 4.6, 6.8, 8.8, 11.0, 13.2, 15.6, 17.8], // banners
  sw: [2.6, 4.8, 7.0, 9.0, 11.2, 13.4, 15.8, 18.0], // counters (the snap)
  pops: [2.8, 3.4, 11.2, 13.4, 15.8], // the battery box, the battery's line, the power gauge, half and half, the efficiency gauge
  lock: 19.8,
  banF: 20.6,
  card: 21.8,
  pulse: 23.4,
};
const V = 12,
  RS = 4; // volts, ohms
// the load resistance (ohms) as keyframes [t, RL]; the page and the sound evaluate the same monotone cubic
const DK = [
  [0, 4],
  [1.6, 4],
  [2.4, 4],
  [7.0, 4],
  [8.0, 0.5],
  [9.0, 0.5],
  [10.6, 18],
  [11.2, 18],
  [12.8, 4],
  [13.0, 4],
  [15.6, 4],
  [16.8, 10],
  [17.8, 4],
  [40, 4],
];

// ------------------------------------------------------------------ maths first (asserted, the build fails otherwise)
const P = (rl) => (V * V * rl) / ((RS + rl) * (RS + rl));
const ETA = (rl) => rl / (RS + rl);
const SLOPE = (rl) => (V * V * (RS - rl)) / Math.pow(RS + rl, 3);
(function assertMath() {
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y))))
      throw new Error(`${what}: ${x} vs ${y}`);
  };
  // 1. the maximum of the power curve is at RL = Rs, and it is V^2 / (4 Rs) = 9 W
  let best = 0,
    arg = 0;
  for (let rl = 0.001; rl <= 200; rl += 0.001) {
    const p = P(rl);
    if (p > best) {
      best = p;
      arg = rl;
    }
  }
  near(arg, RS, 1e-3, "the maximum is at RL = Rs");
  near(best, (V * V) / (4 * RS), 1e-9, "P_max = V^2 / (4 Rs)");
  near(P(RS), 9, 1e-12, "P_max = 9 W");
  // 2. the slope: dP/dRL = V^2 (Rs - RL) / (Rs + RL)^3 is positive below the peak, zero at it, negative above it (and equals the numerical derivative)
  near(SLOPE(RS), 0, 1e-12, "the slope is zero at the peak");
  if (!(SLOPE(2) > 0 && SLOPE(8) < 0)) throw new Error("the slope must change sign at the peak");
  for (const rl of [0.5, 2.5, 5.5, 12, 18]) {
    const h = 1e-6;
    near(
      SLOPE(rl),
      (P(rl + h) - P(rl - h)) / (2 * h),
      1e-6,
      "analytic slope = numerical slope at " + rl,
    );
  }
  // 3. both ends give nothing: RL -> 0 (a short) and RL -> infinity (open circuit)
  if (!(P(0.001) < 0.01 && P(1e6) < 0.01)) throw new Error("the power must vanish at both ends");
  // 4. the power drawn from the source is split into what is wasted in Rs and what is delivered to RL
  for (const rl of [0.5, 1, 4, 9, 18]) {
    const I = V / (RS + rl);
    near(V * I, I * I * RS + I * I * rl, 1e-12, "power in = wasted + delivered at " + rl);
    near(I * I * rl, P(rl), 1e-12, "I^2 RL = P at " + rl);
    near((I * I * rl) / (V * I), ETA(rl), 1e-12, "efficiency = RL / (Rs + RL) at " + rl);
  }
  near(ETA(RS), 0.5, 1e-12, "at maximum power the efficiency is 50 %");
  // 5. the curve is symmetric in the logarithm of RL about Rs: P(RL) = P(Rs^2 / RL)
  for (const rl of [0.5, 1, 2, 8, 16])
    near(P(rl), P((RS * RS) / rl), 1e-12, "P(RL) = P(Rs^2 / RL)");
  // 6. the picture of the rectangle: the battery's line is V_L = V - I Rs; the operating point of a load RL is where the ray V = RL I crosses it;
  //    the rectangle under the point has area V_L I = the power, the rectangle above it (up to V) has area (V - V_L) I = the power wasted in Rs,
  //    the heights are in the ratio of the efficiency, and the biggest rectangle that fits under the line has a corner at (V / (2 Rs), V / 2)
  for (const rl of [0.5, 1, 2, 4, 6, 9, 18]) {
    const I = V / (RS + rl),
      VL = V - I * RS;
    near(VL, rl * I, 1e-12, "the ray V = RL I crosses the line at the operating point");
    near(VL * I, P(rl), 1e-12, "the blue rectangle V_L I is the power");
    near(
      (V - VL) * I,
      I * I * RS,
      1e-12,
      "the red rectangle (V - V_L) I is the power wasted in Rs",
    );
    near(VL / V, ETA(rl), 1e-12, "V_L / V is the efficiency");
  }
  let bestA = 0,
    bestI = 0;
  for (let I = 0; I <= V / RS; I += 1e-4) {
    const area = I * (V - I * RS);
    if (area > bestA) {
      bestA = area;
      bestI = I;
    }
  }
  near(bestI, V / (2 * RS), 1e-3, "the biggest rectangle has half the short-circuit current");
  near(bestA, 9, 1e-6, "its area is 9 W");
  near(V - bestI * RS, V / 2, 1e-3, "and half the voltage");
  // 7. every keyframe lies inside the plot (0 .. 20 ohms)
  for (const k of DK) if (!(k[1] > 0 && k[1] <= 20)) throw new Error("a key leaves the plot: " + k);
  console.log(
    "maths ok: P = V^2 RL / (Rs + RL)^2 peaks at RL = Rs = 4 ohm with 9 W = V^2 / (4 Rs), the slope is +, 0, - around it, the power in equals the " +
      "waste plus the delivered power, the efficiency RL / (Rs + RL) is 50 % at the peak, P(RL) = P(Rs^2 / RL)",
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
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261129);
const BOOKMARK = (s) =>
  `<svg width="${s}" height="${Math.round(s * 1.3)}" viewBox="0 0 24 32" style="margin-left:14px;flex:none"><path d="M3 2h18v28l-9-7-9 7z" fill="${C.red}"/></svg>`;
const HANDLE = (s) =>
  `<svg width="${s}" height="${s}" viewBox="0 0 24 24" style="margin-right:14px;flex:none"><rect x="3" y="3" width="18" height="18" rx="5.5" fill="none" stroke="#fff" stroke-width="2"/><circle cx="12" cy="12" r="4.2" fill="none" stroke="#fff" stroke-width="2"/><circle cx="17.2" cy="6.8" r="1.2" fill="#fff"/></svg>`;

// ------------------------------------------------------------------ geometry (canvas pixels)
const PC = [90, 340, 900, 240]; // the circuit with the battery's inside
const PD = [90, 595, 900, 460]; // the voltage-current picture: the power rectangle
const PM = [90, 1068, 900, 182]; // the power and efficiency gauges
const CIR = { xl: 200, xr: 800, yt: 425, yb: 525, rs0: 290, rs1: 410, rl0: 445, rl1: 505 };
const DIA = { ix0: 200, ix1: 920, vy0: 1010, vy1: 668, imax: 3, vmax: 12 }; // I 0..3 A, V 0..12 V
const GAU = { x0: 340, x1: 850, yp: 1118, ye: 1192, pmax: 10 }; // gauges: power 0..10 W, efficiency 0..100 %

// ------------------------------------------------------------------ header and labels
const header = `
<div id="flash0"></div>
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{MAXIMUM POWER TRANSFER}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("MATCH THE LOAD, GET THE MOST POWER")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 800, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, op = 1, color = C.white, bg = false) =>
  box({
    id,
    cx,
    cy,
    w,
    h: 40,
    size,
    color,
    html: tx(tex),
    style:
      (op === 1 ? "" : `opacity:${op};`) +
      (bg ? "background:rgba(10,10,16,.9);border-radius:10px;" : ""),
  });
const labels = [
  // the circuit
  lab("lBat", 315, 372, 300, 24, it("INSIDE THE BATTERY"), 0, C.white),
  lab("lV", 265, 500, 90, 34, `${V}\\,\\textit{V}`, 1, C.white),
  lab("lRs", 385, 478, 180, 36, `R_{s}=${RS}\\,\\Omega`, 1, C.red),
  lab("lRL", 885, 440, 80, 36, "R_{L}", 1, C.blue),
  lab("lI", 595, 392, 50, 34, "I=", 1, C.white),
  // the picture of the power rectangle
  lab("lLine", 810, 872, 340, 24, it("THE BATTERY'S LINE"), 0, C.white),
  lab("lVy", 215, 640, 120, 30, "V\\,(V)", 1, C.white),
  lab("lIx", 560, 1040, 120, 30, "I\\,(A)", 1, C.white),
  lab("lPow", 400, 900, 220, 26, it("POWER"), 0, C.white),
  lab("lWst", 400, 700, 220, 26, it("WASTED"), 0, C.white),
  lab("lRay", 600, 900, 80, 36, "R_{L}", 0, C.blue, true),
  lab("lHV", 720, 742, 300, 26, it("HALF THE VOLTAGE"), 0, C.white),
  lab("lHI", 720, 782, 300, 26, it("HALF THE CURRENT"), 0, C.white),
  // the gauges
  lab("lGP", 215, 1118, 180, 26, it("POWER"), 0, C.blue),
  lab("lMx", 799, 1092, 120, 24, it("MAX"), 0, C.white),
  lab("lGE", 220, 1192, 230, 26, it("EFFICIENCY"), 0, C.purple),
].join("");

// ------------------------------------------------------------------ counters, formulas, banners
const CY_CNT = 1305,
  CY_FM = 1390;
const mkC = (id, tex, color = C.blue, size = 50, hidden = true) =>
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
const counters = [
  mkC("c0", it("THE BEST LOAD MATCHES THE BATTERY"), C.blue, 40, false),
  mkC("c1", it("A BATTERY LOSES VOLTAGE INSIDE"), C.blue, 44),
  mkC("c2", it("POWER = VOLTAGE ") + "\\times" + it(" CURRENT"), C.blue, 46),
  mkC("c3", it("TINY LOAD: THE VOLTAGE COLLAPSES"), C.red, 42),
  mkC("c4", it("HUGE LOAD: THE CURRENT VANISHES"), C.purple, 42),
  mkC("c5", it("SLIDE THE LOAD: THE AREA CHANGES"), C.blue, 42),
  mkC("c6", it("BEST: HALF VOLTAGE, HALF CURRENT"), C.blue, 42),
  mkC("c7", it("BUT HALF THE POWER IS WASTED"), C.red, 44),
  mkC("c8", it("MATCH IT WHEN POWER MATTERS"), C.blue, 44),
  mkC("cfin", it("MATCH THE LOAD"), C.blue, 56),
].join("");
const mkF = (id, tex, size = 46, hidden = true) =>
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
const FORM = [
  ["fm0", "R_{L}=R_{s}", 50, false],
  ["f1", "V_{L}=V-I\\,R_{s}", 50],
  ["f2", "P=V_{L}\\,I", 54],
  ["f3", "R_{L}\\to0\\;\\Rightarrow\\;V_{L}\\to0", 46],
  ["f4", "R_{L}\\to\\infty\\;\\Rightarrow\\;I\\to0", 46],
  ["f5", it("THE LOAD IS THE SLOPE OF THE RAY"), 38],
  ["f6", "R_{L}=R_{s}\\;\\Rightarrow\\;P_{max}=\\dfrac{V^{2}}{4R_{s}}", 42],
  ["f7", "\\eta=\\dfrac{V_{L}}{V}=50\\%", 46],
  ["f8", it("ANTENNAS AND AMPLIFIERS USE THIS TRICK"), 34],
  ["f9", "R_{L}=R_{s}", 54],
];
const formulas = FORM.map(([id, t, s, hid]) => mkF(id, t, s, hid === undefined ? true : hid)).join(
  "",
);

const BN = { x: 130, y: 1450, w: 820, h: 96 };
const bn = (id, l1, l2, op) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2">${tx(l2)}</div></div>`;
const banners = [
  bn("bn0", it("WHICH LOAD GETS THE MOST POWER FROM A BATTERY?"), it("MAXIMUM POWER TRANSFER"), 1),
  bn("bn1", it("A BATTERY IS NOT PERFECT"), it("IT HAS A RESISTANCE INSIDE"), 0),
  bn("bn2", it("THE RECTANGLE UNDER THE LINE"), it("ITS AREA IS THE POWER OF THE LOAD"), 0),
  bn("bn3", it("A TINY LOAD"), it("A FLAT RECTANGLE: NO POWER"), 0),
  bn("bn4", it("A HUGE LOAD"), it("A TALL THIN RECTANGLE: NO POWER"), 0),
  bn("bn5", it("SLIDE THE LOAD"), it("WATCH THE AREA GROW, THEN SHRINK"), 0),
  bn("bn6", it("THE FATTEST RECTANGLE"), it("HALF THE VOLTAGE, HALF THE CURRENT"), 0),
  bn("bn7", it("THE PRICE"), it("THE RED HALF IS WASTED INSIDE"), 0),
  bn("bn8", it("WHEN POWER MATTERS"), it("ANTENNAS, AUDIO, SENSORS"), 0),
  bn("bnF", it("MATCH THE LOAD"), "R_{L}=R_{s}", 0),
].join("\n");
const banner = `<div id="banner">${banners}</div>`;

const CARD = { x: 90, y: 1430, w: 900, h: 230 };
const card = `<div id="card" style="left:${CARD.x}px;top:${CARD.y}px;width:${CARD.w}px;height:${CARD.h}px;opacity:0">
  <div id="ctaglow" style="position:absolute;left:100px;top:80px;width:700px;height:110px;border-radius:55px;background:radial-gradient(ellipse at center,rgba(0,136,255,.45),transparent 70%);opacity:0"></div>
  <div id="ct1" class="t" style="left:0;top:12px;width:900px;height:60px;font-size:42px;color:${C.red};opacity:0">${tx(it("SAVE THIS"))}${BOOKMARK(34)}</div>
  ${box({ id: "ct2", cx: 450, cy: 100, w: 880, h: 52, size: 35, color: C.blue, html: tx(it("WHAT LOAD DOES YOUR PHONE SEE?")), style: "opacity:0" })}
  ${box({ id: "ct2b", cx: 450, cy: 150, w: 880, h: 44, size: 32, color: C.blue, html: tx(it("COMMENT BELOW ") + "\\downarrow"), style: "opacity:0" })}
  <div id="ct3" class="t" style="left:0;top:180px;width:900px;height:44px;font-size:30px;color:rgba(255,255,255,.7);opacity:0">${HANDLE(30)}${tx(it("@MAE.ACADEMY"))}</div>
</div>`;

// ------------------------------------------------------------------ guards
const allHtml = [header, labels, counters, formulas, banner, card].join("");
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
  JSON.stringify({ ...T, dur: DUR, DK, V, RS }),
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
#flash0{position:absolute;left:0;top:0;width:${W}px;height:700px;background:radial-gradient(ellipse at 50% 22%,rgba(255,0,68,.5),transparent 65%);opacity:0}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.panel{position:absolute;border-radius:28px;background:rgba(30,30,46,.55);border:1px solid rgba(255,255,255,.1)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{position:absolute;left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px;border-radius:24px;background:rgba(255,0,68,.08);border:2px solid rgba(255,0,68,.55)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;white-space:nowrap}
.ba .l1{font-size:26px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
#card{position:absolute;border-radius:36px;background:rgba(30,30,46,.55);border:2px solid rgba(255,0,68,.5);overflow:hidden}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = {
  T,
  PC,
  PD,
  PM,
  CIR,
  DIA,
  GAU,
  DK,
  V,
  RS,
  spark: Array.from({ length: 28 }, () => ({
    a: rnd() * Math.PI * 2,
    d: 160 + rnd() * 320,
    r: 2.5 + rnd() * 3.5,
  })),
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Maximum Power Transfer</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PC[0]}px;top:${PC[1]}px;width:${PC[2]}px;height:${PC[3]}px"></div>
<div class="panel" style="left:${PD[0]}px;top:${PD[1]}px;width:${PD[2]}px;height:${PD[3]}px"></div>
<div class="panel" style="left:${PM[0]}px;top:${PM[1]}px;width:${PM[2]}px;height:${PM[3]}px"></div>
<div id="glow" style="position:absolute;left:90px;top:340px;width:900px;height:910px;border-radius:40px;background:radial-gradient(ellipse at center,rgba(176,38,255,.35),transparent 70%);opacity:0"></div>
<div id="rw" style="position:absolute;left:90px;top:340px;width:900px;height:910px;border-radius:40px;background:radial-gradient(ellipse at center,rgba(255,0,68,.30),transparent 75%);opacity:0"></div>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
${counters}
${formulas}
${banner}
${card}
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
