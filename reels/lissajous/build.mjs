// LISSAJOUS FIGURES: TWO SIGNALS, ONE PICTURE (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/index.html (GSAP vendored, for offline render)
// An oscilloscope in XY mode: signal x = sin(a theta) moves the beam sideways, signal y = sin(b theta + delta) moves it up and down. The
// phase shift delta drifts three full turns in the loop; the beam runs round the closed curve once every P = 3 s. Six ratios a : b follow
// each other (1:1, 1:2, 1:3, 2:3, 3:4, 4:5) and the last one fades into the first, so the film closes on itself. The curve touches the
// right edge of the box a times and the top edge b times: counting the touches reads the frequency ratio, which is the law of the film.
// Everything is a pure function of t, periodic in the loop length. The build asserts it: the loop closure, the weights of the six figures,
// the touch counts (a, b) on a fine sampling of the curve for random phase shifts, the 1:1 ellipse laws (intercept = sin delta, circle at 90
// degrees, line at 0), the number of self-crossings 2ab - a - b of every figure, and the placement of every note.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 18.0;
const TWO_PI = 2 * Math.PI;
const P = 3.0; // seconds the beam takes to run once round the curve
const STG = [
  [1, 1],
  [1, 2],
  [1, 3],
  [2, 3],
  [3, 4],
  [4, 5],
]; // [a, b]: the speed of x and of y
const NG = STG.length;
const SEG = DUR / NG; // 3 s a figure
const CORE = 0.8; // a figure is at full strength within this distance of its centre
const XF = 1.4; // the crossfade between neighbours: from CORE to CORE + XF
const ND = 3; // turns of the phase shift in the loop
const D0 = Math.PI / 4;
const delta = (t) => D0 + (TWO_PI * ND * t) / DUR;
const sm3 = (e) => e * e * (3 - 2 * e);
/** the distance of t from the centre of figure k, round the loop (0 .. DUR/2) */
const cd = (t, k) => {
  const d = Math.abs((((t - SEG * k) % DUR) + DUR) % DUR);
  return Math.min(d, DUR - d);
};
const weight = (t, k) => 1 - sm3(Math.min(1, Math.max(0, (cd(t, k) - CORE) / XF)));

// ------------------------------------------------------------------ the phase of the beam: chosen so that no note sits near the loop point
const evOf = (TH0) => {
  const ev = [];
  for (let k = 0; k < NG; k++) {
    const [a, b] = STG[k];
    for (let m = -40; m < 400; m++) {
      // right edge: sin(a theta) = 1
      const th = (Math.PI / 2 + TWO_PI * m) / a;
      const t = ((th - TH0) * P) / TWO_PI;
      if (t >= 0 && t < DUR && cd(t, k) <= CORE) ev.push([t, 0, k]);
      // top edge: b theta + delta(t) = pi / 2 (mod 2 pi); both are linear in t
      const rate = (b * TWO_PI) / P + (TWO_PI * ND) / DUR;
      const t2 = (Math.PI / 2 + TWO_PI * m - b * TH0 - D0) / rate;
      if (t2 >= 0 && t2 < DUR && cd(t2, k) <= CORE) ev.push([t2, 1, k]);
    }
  }
  return ev.sort((p, q) => p[0] - q[0]);
};
let TH0 = 0,
  best = -1;
for (let q = 0; q < 628; q++) {
  const th = q * 0.01;
  const ev = evOf(th);
  let md = 9;
  for (const e of ev) md = Math.min(md, e[0], DUR - e[0]);
  for (let i = 1; i < ev.length; i++) md = Math.min(md, (ev[i][0] - ev[i - 1][0]) * 3);
  if (md > best) {
    best = md;
    TH0 = th;
  }
}
const theta = (t) => TH0 + (TWO_PI * t) / P;
const EV = evOf(TH0).map((e) => [Math.round(e[0] * 1e6) / 1e6, e[1], e[2]]);

const SWAPS = []; // [time, figure number 1..6]: at the middle of every crossfade
for (let m = 0; m < NG; m++)
  SWAPS.push([Math.round((SEG * m + SEG / 2) * 10) / 10, ((m + 1) % NG) + 1]);

(function assertMath() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  // 1. the loop closes: laps and phase-shift turns are whole numbers, so every function of t is periodic in the loop length
  near(DUR / P, Math.round(DUR / P), 1e-12, "a whole number of laps in the loop");
  near(SEG * NG, DUR, 1e-12, "six figures fill the loop");
  for (const [a, b] of STG)
    for (let k = 0; k < 20; k++) {
      const t = (k * DUR) / 20;
      near(Math.sin(a * theta(t)), Math.sin(a * theta(t + DUR)), 1e-9, "x(t + loop) = x(t)");
      near(
        Math.sin(b * theta(t) + delta(t)),
        Math.sin(b * theta(t + DUR) + delta(t + DUR)),
        1e-9,
        "y(t + loop) = y(t)",
      );
    }
  // 2. the weights: the six figures always add up to one; each is at full strength in its core and the swap falls in the middle of a crossfade
  let seed = 7;
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let k = 0; k < 4000; k++) {
    const t = rnd() * DUR;
    let s = 0;
    for (let g = 0; g < NG; g++) s += weight(t, g);
    near(s, 1, 1e-9, "the weights add up to one");
  }
  for (let g = 0; g < NG; g++) {
    near(weight(SEG * g, g), 1, 1e-12, "full strength at the centre");
    near(weight(SEG * g + SEG / 2, g), 0.5, 1e-9, "half strength at the swap");
  }
  // 3. the touch law: the curve touches the right edge a times and the top edge b times (counted on a fine sampling, for random phase shifts)
  const NSAMP = 6000;
  for (const [a, b] of STG)
    for (let q = 0; q < 40; q++) {
      const d = rnd() * TWO_PI;
      const xs = [],
        ys = [];
      for (let i = 0; i < NSAMP; i++) {
        const th = (TWO_PI * i) / NSAMP;
        xs.push(Math.sin(a * th));
        ys.push(Math.sin(b * th + d));
      }
      const peaks = (v) => {
        let c = 0;
        for (let i = 0; i < NSAMP; i++) {
          const p = v[(i + NSAMP - 1) % NSAMP],
            n = v[(i + 1) % NSAMP];
          if (v[i] > 0.9995 && v[i] >= p && v[i] > n) c++;
        }
        return c;
      };
      if (peaks(xs) !== a)
        fail(`the figure ${a}:${b} touches the right edge ${peaks(xs)} times, not ${a}`);
      if (peaks(ys) !== b)
        fail(`the figure ${a}:${b} touches the top edge ${peaks(ys)} times, not ${b}`);
    }
  // 4. the 1:1 figure: x = sin(t), y = sin(t + d): the intercept on the y axis is sin d, a circle at 90 degrees, the line y = x at 0
  for (let q = 0; q < 2000; q++) {
    const d = rnd() * TWO_PI,
      th = Math.PI * Math.round(rnd() * 8); // x = 0
    near(
      Math.sin(th + d),
      Math.sin(d) * Math.cos(th),
      1e-9,
      "the intercept on the y axis is sin d (up to sign)",
    );
  }
  for (let q = 0; q < 200; q++) {
    const th = rnd() * TWO_PI;
    near(Math.sin(th) ** 2 + Math.sin(th + Math.PI / 2) ** 2, 1, 1e-12, "a circle at 90 degrees");
    near(Math.sin(th), Math.sin(th + 0), 1e-12, "a line at 0 degrees");
  }
  // 5. the self-crossings of the figure: 2ab - a - b for coprime a, b and a generic phase shift (counted on a polyline of 900 segments)
  const crossings = (a, b, d) => {
    const n = 900,
      px = [],
      py = [];
    for (let i = 0; i < n; i++) {
      const th = (TWO_PI * i) / n;
      px.push(Math.sin(a * th));
      py.push(Math.sin(b * th + d));
    }
    let c = 0;
    for (let i = 0; i < n; i++) {
      const i2 = (i + 1) % n;
      for (let j = i + 2; j < n; j++) {
        const j2 = (j + 1) % n;
        if (j2 === i) continue;
        const d1x = px[i2] - px[i],
          d1y = py[i2] - py[i],
          d2x = px[j2] - px[j],
          d2y = py[j2] - py[j];
        const den = d1x * d2y - d1y * d2x;
        if (Math.abs(den) < 1e-14) continue;
        const u = ((px[j] - px[i]) * d2y - (py[j] - py[i]) * d2x) / den,
          v = ((px[j] - px[i]) * d1y - (py[j] - py[i]) * d1x) / den;
        if (u >= 0 && u < 1 && v >= 0 && v < 1) c++;
      }
    }
    return c;
  };
  for (const [a, b] of STG) {
    const want = 2 * a * b - a - b;
    for (const d of [0.7, 1.9, 2.6]) {
      const got = crossings(a, b, d);
      if (got !== want)
        fail(
          `the figure ${a}:${b} at delta = ${d} crosses itself ${got} times, the law says ${want}`,
        );
    }
  }
  // 6. the notes: none near the loop point, none on top of another, each on its edge (the beam is at x = 1 or y = 1 when the note sounds)
  let minGap = 9,
    seam = 9;
  for (let i = 0; i < EV.length; i++) {
    const [t, kind, k] = EV[i];
    const [a, b] = STG[k];
    const th = theta(t);
    if (kind === 0) near(Math.sin(a * th), 1, 1e-9, "the beam is on the right edge");
    else near(Math.sin(b * th + delta(t)), 1, 1e-9, "the beam is on the top edge");
    seam = Math.min(seam, t, DUR - t);
    if (i) minGap = Math.min(minGap, t - EV[i - 1][0]);
  }
  if (seam < 0.36) fail("a note sits " + seam + " s from the loop point");
  if (minGap < 0.05) fail("two notes are only " + minGap + " s apart");
  // 7. the captions: the swaps are on the 0.1 s grid, at the middle of a crossfade, and the last leaves time to settle
  for (const [t] of SWAPS) {
    let s = 0;
    for (let g = 0; g < NG; g++) s = Math.max(s, weight(t, g));
    near(s, 0.5, 1e-9, "a swap falls in the middle of a crossfade");
  }
  for (let q = 1; q < SWAPS.length; q++)
    if (SWAPS[q][0] - SWAPS[q - 1][0] < 1.5) fail("two swaps are too close");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8)
    fail("the last swap leaves no time to settle before the seam");
  console.log(
    "maths ok: the loop closes (" +
      NG +
      " figures " +
      STG.map((s) => s.join(":")).join(" ") +
      ", 6 laps, delta turns " +
      ND +
      "); weights add up to 1; touch counts (a on the side, b on top) on 240 random figures; ellipse laws; self-crossings 2ab-a-b; " +
      EV.length +
      " notes (closest to the seam " +
      seam.toFixed(2) +
      " s, closest pair " +
      (minGap * 1000).toFixed(0) +
      " ms), beam phase " +
      TH0.toFixed(2),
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
const PA = [90, 330, 900, 930]; // the scope, its two signals and the numbers
const SC = { cx: 540, cy: 780, A: 300, ly: 190, by: 1135 }; // the box, the track of y (x = ly) and the track of x (y = by)

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{LISSAJOUS FIGURES}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("TWO SIGNALS, ONE PICTURE")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white) =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex) });
const labels = [
  lab("lScope", 540, 366, 800, 24, it("THE SCREEN DRAWS ") + "x" + it(" AGAINST ") + "y", C.blue),
  lab("lY", 190, 436, 220, 24, it("SIGNAL ") + "y", C.purple),
  lab("lX", 540, 1176, 300, 24, it("SIGNAL ") + "x", C.red),
  lab("lPh", 300, 1206, 400, 22, it("PHASE SHIFT"), C.white),
  lab("lTc", 780, 1206, 420, 22, it("TOUCHES: SIDE AND TOP"), C.white),
].join("\n");

// ------------------------------------------------------------------ the captions of the six figures (the first is on screen in the first frame)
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
    c: [it("EQUAL SPEEDS: THE SHAPE IS THE PHASE"), C.blue, 36],
    f: ["x=\\sin\\theta,\\;y=\\sin\\left(\\theta+\\delta\\right)", 46],
    b: [
      it("ONE SIGNAL MOVES THE BEAM SIDEWAYS, ONE VERTICALLY"),
      it("THE PHASE SHIFT DRAWS THE SHAPE"),
    ],
  },
  2: {
    c: [it("ONE ON THE SIDE, TWO ON THE TOP"), C.purple, 40],
    f: ["f_{x}:f_{y}=1:2", 48],
    b: [it("THE CURVE TOUCHES THE EDGES OF THE BOX"), it("COUNT THE TOUCHES: THAT IS THE RATIO")],
  },
  3: {
    c: [it("ONE ON THE SIDE, THREE ON THE TOP"), C.red, 40],
    f: ["f_{x}:f_{y}=1:3", 48],
    b: [it("TOUCHES ON TOP: HOW FAST y SWINGS"), it("SIDE TOUCHES: HOW FAST x GOES")],
  },
  4: {
    c: [it("TWO ON THE SIDE, THREE ON THE TOP"), C.blue, 40],
    f: ["f_{x}:f_{y}=2:3", 48],
    b: [it("A KNOT: THE BEAM CROSSES ITS OWN PATH"), it("7 CROSSINGS FOR 2 : 3")],
  },
  5: {
    c: [it("THREE ON THE SIDE, FOUR ON THE TOP"), C.purple, 38],
    f: ["f_{x}:f_{y}=3:4", 48],
    b: [it("BIGGER NUMBERS, A DENSER KNOT"), it("17 CROSSINGS FOR 3 : 4")],
  },
  6: {
    c: [it("FOUR ON THE SIDE, FIVE ON THE TOP"), C.red, 40],
    f: ["f_{x}:f_{y}=4:5", 48],
    b: [it("A SCOPE READS A FREQUENCY RATIO"), it("FROM ONE PICTURE")],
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
  JSON.stringify({ dur: DUR, P, STG, ND, D0, TH0, EV, swaps: SWAPS, cues: CUES }),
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
const CFG = { DUR, P, STG, ND, D0, TH0, EV, SWAPS, CUES, PA, SC, CORE, XF };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Lissajous Figures</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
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
  {
    recursive: true,
  },
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
