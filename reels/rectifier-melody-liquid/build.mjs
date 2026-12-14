// HOW A 3-PHASE FULLY CONTROLLED BRIDGE RECTIFIER WORKS, WITH THE GATE PULSES AS MUSIC (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// Six thyristors, resistive load, firing angle alpha. T1..T6 are fired in order, 60 degrees apart (T1 at 30 deg + alpha), and the pair that
// conducts gives v_o = a line voltage: six humps per cycle, average (3 sqrt(3)/pi) Vm cos(alpha). Every gate pulse plays one note of an original
// six-note hook (one note per thyristor), so the sound is the firing sequence. alpha rises to 60 deg and back, which delays and then
// rushes the pulses (the melody swings with it). Everything is a closed-form function of the wrapped time: the film is exactly periodic.
// The shared maths is in maths.js (asserted here, drawn in the page).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;
const mathsSrc = fs.readFileSync(new URL("./maths.js", import.meta.url), "utf8");
const MM = new Function(mathsSrc + "; return MM;")();

import { glass as lglass, css as lcss, ORBS } from "../_liquid/lib.mjs";
const C = { red: "#FF0044", blue: "#0072DC", purple: "#B026FF", white: "#14213D" }; // blue = the reading blue on pale glass, white = the ink of the light style
const W = 1080,
  H = 1920,
  DUR = MM.DUR;
const TAU2 = 2 * Math.PI;
const D2R = MM.D2R;
const fail = (m) => {
  throw new Error(m);
};
const near = (x, y, tol, what) => {
  if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
};

(function assertMaths() {
  // the three phase voltages sum to zero
  for (let n = 0; n < 200; n++) {
    const th = n * 0.137;
    near(MM.vph(0, th) + MM.vph(1, th) + MM.vph(2, th), 0, 1e-12, "va + vb + vc = 0");
  }
  // for alpha = 0 the conducting pair is the one with the highest line voltage: v_o = max over the six line voltages, and it is the top of the six humps
  for (let n = 0; n < 720; n++) {
    const th = n * 0.5 * D2R;
    let mx = -9;
    for (let s = 0; s < 6; s++) mx = Math.max(mx, MM.vLine(s, th));
    near(MM.vo(th, 0), mx, 1e-9, "alpha = 0: v_o is the highest line voltage");
  }
  // never negative for alpha <= 60 deg (resistive load, continuous conduction); continuous for alpha = 0; for alpha > 0 the ideal bridge
  // steps from one line voltage to the next at the firing instant, and only there
  for (const al of [0, 15, 30, 45, 60]) {
    let prev = MM.vo(-0.0001, al),
      prevSeg = MM.seg(-0.0001, al)[0];
    for (let n = 0; n < 3600; n++) {
      const th = n * 0.1 * D2R;
      const v = MM.vo(th, al);
      const sg = MM.seg(th, al)[0];
      if (v < -1e-9) fail("v_o negative at alpha = " + al);
      if (Math.abs(v - prev) > 0.02 && (al === 0 || sg === prevSeg))
        fail("v_o jumps at alpha = " + al + ", theta = " + (th / D2R).toFixed(1));
      prev = v;
      prevSeg = sg;
    }
    // the average over one cycle against the closed form (3 sqrt(3)/pi) cos(alpha)
    let sum = 0;
    const N = 36000;
    for (let n = 0; n < N; n++) sum += MM.vo(((n + 0.5) / N) * TAU2, al);
    near(sum / N, MM.VDC(al), 1e-6, "average at alpha = " + al);
    near(MM.VDC(al) / MM.VDC(0), Math.cos(al * D2R), 1e-12, "average ratio = cos(alpha)");
  }
  near(MM.VDC(60) / MM.VDC(0), 0.5, 1e-12, "half the average at alpha = 60");
  // six pulses a cycle, in the order T1 .. T6, 60 deg apart in the supply phase minus alpha
  if (MM.PULSES.length !== 36) fail("36 pulses expected");
  MM.PULSES.forEach((p, i) => {
    if (p.thy !== i % 6) fail("firing order");
    const th = MM.OMEGA * p.t;
    near(th / D2R - MM.alphaDeg(p.t), 30 + 60 * i, 1e-9, "pulse " + i + " at 30 + 60 n + alpha");
    if (i > 0 && !(p.t > MM.PULSES[i - 1].t)) fail("pulses out of order");
  });
  // the segment that starts at pulse n is the one whose upper or lower device is T_(n mod 6)
  for (const p of MM.PULSES) {
    const th = MM.OMEGA * (p.t + 1e-6);
    const [s] = MM.seg(th, MM.alphaDeg(p.t + 1e-6));
    if (MM.FIRED[s] !== p.thy) fail("pulse " + p.n + " does not start segment " + p.thy);
  }
  // the pulses leave the loop point alone: the nearest is more than 0.2 s from it
  for (const p of MM.PULSES)
    if (p.t < 0.2 || p.t > DUR - 0.2) fail("a pulse sits on the loop point: " + p.t);
  // the film closes: alpha and its slope at both ends, the supply phase in whole cycles
  near(MM.alphaDeg(0), MM.alphaDeg(DUR), 1e-12, "alpha closes");
  near(
    (MM.alphaDeg(1e-4) - MM.alphaDeg(0)) / 1e-4,
    (MM.alphaDeg(DUR) - MM.alphaDeg(DUR - 1e-4)) / 1e-4,
    1e-3,
    "alpha slope closes",
  );
  near(MM.OMEGA * DUR, TAU2 * 6, 1e-12, "six whole cycles");
  // alpha never makes the rhythm stop or run backwards: dalpha/dt < w
  let dmax = 0;
  for (let t = 0; t < DUR; t += 0.01)
    dmax = Math.max(dmax, Math.abs(MM.alphaDeg(t + 0.01) - MM.alphaDeg(t)) / 0.01);
  if (!(dmax * D2R < 0.4 * MM.OMEGA)) fail("alpha changes too fast: " + dmax + " deg/s");
  console.log(
    "maths ok: va+vb+vc=0; alpha=0: v_o=max of the six line voltages; continuous at alpha=0, >= 0 up to alpha=60, steps only at the firing instants; mean=(3 sqrt3/pi) cos(alpha) (half at 60); 36 pulses in the order T1..T6 at 30+60n+alpha; the loop closes (max dalpha/dt " +
      dmax.toFixed(1) +
      " deg/s of " +
      (MM.OMEGA / D2R).toFixed(0) +
      ")",
  );
})();

const SWAPS = MM.SWAPS;
(function assertFilm() {
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 4 - Math.round(sw * 4)) > 1e-9) fail("swap off the 0.25 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8) fail("the last swap leaves no time to settle");
  const st = Object.fromEntries(
    SWAPS.map(([t, g], i) => [g, [t, i + 1 < SWAPS.length ? SWAPS[i + 1][0] : DUR]]),
  );
  const inside = (w, g, what) => {
    if (!(w[0] >= st[g][0] + 0.2 - 1e-9 && w[1] <= st[g][1] + 1e-9))
      fail("the overlay " + what + " is outside its caption");
  };
  inside(MM.WIN.ticks, 2, "ticks");
  inside(MM.WIN.line, 3, "line voltages");
  inside(MM.WIN.alpha, 4, "alpha");
  console.log(
    "film ok: swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; every overlay sits inside the caption that names it",
  );
})();

// ------------------------------------------------------------------ helpers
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
const PA = [90, 318, 900, 812]; // the drawing window
const PB = [90, 1142, 900, 118]; // the three readouts
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 52, color: C.red, html: tx("\\textbf{\\textit{3-PHASE RECTIFIER}}"), style: "text-shadow:0 2px 18px rgba(255,0,68,.22)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("SIX THYRISTORS, ONE MELODY")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.06)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1166, 290, 24, "\\alpha" + it(" FIRING ANGLE"), C.white),
  lab("lSg", 540, 1166, 290, 24, "V_{dc}/V_{dc0}" + it(" AVERAGE"), C.red),
  lab("lMg", 840, 1166, 290, 24, "v_o/V_{LL,pk}" + it(" NOW"), C.white),
].join("\n");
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
    c: [it("A 3-PHASE THYRISTOR BRIDGE"), C.red, 33],
    f: ["V_{LL}=\\sqrt{3}\\,V_{ph}", 54],
    b: [it("SIX SWITCHES FEED ONE DC LOAD"), it("EACH PULSE IS ONE NOTE")],
  },
  2: {
    c: [it("ONE GATE PULSE EVERY 60°"), C.blue, 34],
    f: ["T_1\\!\\to T_2\\!\\to T_3\\!\\to T_4\\!\\to T_5\\!\\to T_6", 46],
    b: [it("FIRING ORDER 1-2-3-4-5-6"), it("SIX NOTES PER CYCLE")],
  },
  3: {
    c: [it("THE OUTPUT RIDES THE HIGHEST LINE VOLTAGE"), C.purple, 28],
    f: ["v_o=\\max\\,v_{LL}", 56],
    b: [it("SIX HUMPS PER CYCLE"), it("RIPPLE AT 6f = 300 HZ")],
  },
  4: {
    c: [it("DELAY EVERY PULSE BY ") + "\\alpha" + it(": THE AVERAGE FALLS"), C.red, 28],
    f: ["V_{dc}=\\frac{3\\sqrt{3}}{\\pi}V_m\\cos\\alpha", 50],
    b: [
      it("AT ") + "\\alpha=60^{\\circ}" + it(" THE AVERAGE IS HALF"),
      it("THE MELODY SWINGS LATE"),
    ],
  },
};
const GS = [1, 2, 3, 4];
const counters = GS.map((g) => mkC("cn" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const banner = `<div id="banner" class="glass" style="left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px"><i class="tint" style="background:rgba(255,0,68,.10)"></i><i class="sp"></i><i class="sh"></i>${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#cn" + g]);
}
// the notes of the sound: every gate pulse plays the note of its thyristor (one note per thyristor, an original six-note hook)
const NOTES = MM.PULSES.map((p) => [Math.round(p.t * 1000) / 1000, p.thy, p.cyc]);
if (NOTES.length !== 36) throw new Error("36 notes expected");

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
  JSON.stringify({ dur: DUR, NOTES, swaps: SWAPS, cues: CUES, mel: MM.MEL, chords: MM.CHORDS }),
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
.ba .l1{font-size:30px;color:rgba(20,33,61,.84);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const ORB2 = [["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"]].map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, SWAPS, CUES, PA, PB };
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>3-Phase Rectifier (light)</title>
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
${mathsSrc}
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
