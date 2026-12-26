// THE PLC SCAN CYCLE: A LATCHING START-STOP RUNG, SCAN BY SCAN (22.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// A PLC does not watch its buttons: every scan it (1) copies the inputs into an image, (2) solves the program on that image, (3) writes the outputs.
// The rung Q = (START + Q) . NOT STOP seals itself in (the Q contact keeps the rung closed after START is released), and a press shorter than one scan can fall
// between two snapshots and never reach the program. The film runs a slowed scan (T = 0.55 s, 40 scans in the loop) with six presses of the two buttons; the
// build runs the scans, checks the truth table of the rung against the power-flow of the ladder, the seal-in, the missed and the caught presses, the closure
// of the state at the seam, and the motor angle (a whole number of blade periods in the loop).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 22.0;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1

// ------------------------------------------------------------------ the PLC model
const TS = 0.55; // seconds per (slowed) scan
const NS = Math.round(DUR / TS);
const PRESS = {
  start: [
    [1.8, 2.6], // caught: the motor starts
    [9.0, 9.3], // shorter than a scan, between two snapshots: missed
    [11.1, 11.8], // caught
  ],
  stop: [
    [7.0, 7.8], // caught: the motor stops
    [13.9, 14.2], // shorter than a scan, between two snapshots: missed
    [16.0, 16.8], // caught
  ],
};
const wrap = (t) => ((t % DUR) + DUR) % DUR;
const inP = (list, t) => list.some(([a, b]) => t >= a && t < b);
const rawS = (t) => (inP(PRESS.start, wrap(t)) ? 1 : 0);
const rawX = (t) => (inP(PRESS.stop, wrap(t)) ? 1 : 0);
// the scans: the input image is taken at the start of the scan, the program solves Q = (S + Q) . NOT X, the output is written at 3/4 of the scan
const SC = [];
{
  let qp = 0;
  for (let k = 0; k < NS; k++) {
    const s = rawS(k * TS),
      x = rawX(k * TS);
    const q = (s || qp) && !x ? 1 : 0;
    SC.push({ s, x, qp, q });
    qp = q;
  }
}
const scanOf = (t, off) => ((Math.floor((wrap(t) - off * TS) / TS) % NS) + NS) % NS;
const Qout = (t) => SC[scanOf(t, 0.75)].q;
const QEV = []; // the instants at which the output changes
for (let k = 0; k < NS; k++)
  if (SC[k].q !== SC[(k + NS - 1) % NS].q) QEV.push([(k + 0.75) * TS, SC[k].q ? 1 : -1]);
const Qs = (t) => {
  const x = wrap(t);
  let v = 0;
  for (const [tt, sg] of QEV) v += sg * ez((x - tt) / 0.5);
  return v;
};
const GR = 720,
  NT = DUR * GR;
let INTQ = 0;
for (let i = 1; i <= NT; i++) INTQ += (0.5 * (Qs((i - 1) / GR) + Qs(i / GR))) / GR;
const OMEGA = ((TAU2 / 3) * 90) / INTQ; // 90 blade periods (30 turns) in the loop: the rotor is back on its blade grid at the seam
const ANGEND = (() => {
  let a = 0;
  for (let i = 1; i <= NT; i++) a += (OMEGA * 0.5 * (Qs((i - 1) / GR) + Qs(i / GR))) / GR;
  return a;
})();

// the program as a ladder: the power flow through the contacts, computed the way the picture draws it
const ladder = (s, q, x) => {
  const B = s || q ? 1 : 0; // node after the START contact and the Q seal-in contact in parallel
  const afterStop = B && !x ? 1 : 0; // the NC STOP contact
  return { B, coil: afterStop };
};

(function assertPlc() {
  const fail = (m) => {
    throw new Error(m);
  };
  if (Math.abs(NS * TS - DUR) > 1e-9) fail("a whole number of scans in the loop");
  // 1. the rung against its Boolean law: all eight combinations
  for (let s = 0; s < 2; s++)
    for (let q = 0; q < 2; q++)
      for (let x = 0; x < 2; x++) {
        const law = (s + q > 0 ? 1 : 0) * (1 - x);
        if (ladder(s, q, x).coil !== law) fail(`truth table: S=${s} Q=${q} X=${x}`);
      }
  // 2. the presses: every sample instant is far from every edge, and the missed / caught pattern is the one the captions say
  const samplesIn = (a, b) => {
    const r = [];
    for (let k = 0; k < NS; k++) if (k * TS >= a && k * TS < b) r.push(k);
    return r;
  };
  for (const list of [PRESS.start, PRESS.stop])
    for (const [a, b] of list)
      for (const e of [a, b]) {
        const d = Math.abs(e / TS - Math.round(e / TS)) * TS;
        if (d < 0.03) fail("a press edge sits on a sample instant: " + e);
      }
  const want = { start: [1, 0, 1], stop: [1, 0, 1] };
  for (const key of ["start", "stop"])
    PRESS[key].forEach(([a, b], i) => {
      const n = samplesIn(a, b).length;
      if ((n > 0 ? 1 : 0) !== want[key][i]) fail(`${key} press ${i} sampled ${n} times`);
      if (want[key][i] === 0 && !(b - a < TS)) fail("a missed press must be shorter than a scan");
    });
  // 3. the state across the seam: the loop starts and ends with Q = 0, the last scan leaves Q = 0
  if (SC[NS - 1].q !== 0 || SC[0].qp !== 0) fail("the output must be off at the seam");
  if (Math.abs(Qs(0) - Qs(DUR - 1e-9)) > 1e-9) fail("the motor ramp must close");
  // 4. the output events: motor on / off exactly when the pattern says (3/4 of the scan after the snapshot)
  const ev = QEV.map(([t, sg]) => [Math.round(t * 10000) / 10000, sg]);
  const wantEv = [
    [2.6125, 1],
    [7.5625, -1],
    [11.9625, 1],
    [16.9125, -1],
  ];
  if (JSON.stringify(ev) !== JSON.stringify(wantEv)) fail("output events: " + JSON.stringify(ev));
  // 5. seal-in: after the first START press is released the output stays on until STOP
  for (let t = 2.8; t < 7.5; t += 0.02)
    if (!(Qout(t) === 1 && (t < 2.6 || rawS(t) === 0))) fail("seal-in broken at " + t);
  // 6. the missed STOP does not stop the motor, the caught one does
  for (let t = 12.4; t < 16.85; t += 0.02)
    if (Qout(t) !== 1) fail("the motor must run through the missed STOP, " + t);
  for (let t = 17.0; t < 22; t += 0.05)
    if (Qout(t) !== 0) fail("the motor must be off after the second STOP");
  for (let t = 8.0; t < 11.9; t += 0.02)
    if (Qout(t) !== 0) fail("the motor must stay off after the missed START, " + t);
  // 7. the motor angle closes on the blade grid and the ramp never runs backwards
  const r = ANGEND / (TAU2 / 3);
  if (Math.abs(r - Math.round(r)) > 1e-9) fail("the motor does not close on its blade grid: " + r);
  for (let t = 0; t < DUR; t += 0.01)
    if (Qs(t) < -1e-9 || Qs(t) > 1 + 1e-9) fail("the ramp leaves 0..1");
  console.log(
    `plc ok: rung = (S + Q) . not X on all 8 input combinations; ${NS} scans of ${TS} s; START presses sampled ${PRESS.start.map(([a, b]) => samplesIn(a, b).length).join("/")}, STOP presses ${PRESS.stop.map(([a, b]) => samplesIn(a, b).length).join("/")} times; output events ${ev.map((e) => e[0].toFixed(3) + (e[1] > 0 ? " on" : " off")).join(", ")}; seal-in holds; the missed STOP leaves the motor on; the rotor closes on its blade grid (${Math.round(r)} periods, omega ${OMEGA.toFixed(2)} rad/s)`,
  );
})();

// ------------------------------------------------------------------ the camera: six poses, never still
const POSES = {
  wide: [540, 720, 1.0], // [centre x, centre y (canvas px), zoom]
  rung: [540, 560, 1.1], // the whole ladder rung
  seal: [380, 580, 1.7], // START, the Q seal-in contact and STOP
  right: [650, 650, 1.35], // STOP, the coil and the motor
  time: [560, 985, 1.25], // the timing diagram
  ring: [330, 800, 1.6], // the scan ring and the buttons
};
const HOLDS = [
  ["wide", 0, 1.0],
  ["rung", 2.0, 3.2],
  ["seal", 4.2, 6.4],
  ["right", 7.4, 8.4],
  ["time", 9.4, 11.0],
  ["ring", 12.0, 12.8],
  ["time", 13.8, 15.2],
  ["right", 16.2, 17.2],
  ["rung", 18.2, 19.4],
  ["wide", 20.4, 22.0],
];
const ezE = (x) => {
  // exponential in-out, renormalised to run exactly 0..1
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["wide", "rung", 1.0, 2.0, "ez"],
  ["rung", "seal", 3.2, 4.2, "ezE"],
  ["seal", "right", 6.4, 7.4, "ezE"],
  ["right", "time", 8.4, 9.4, "ez"],
  ["time", "ring", 11.0, 12.0, "ezE"],
  ["ring", "time", 12.8, 13.8, "ezE"],
  ["time", "right", 15.2, 16.2, "ez"],
  ["right", "rung", 17.2, 18.2, "ez"],
  ["rung", "wide", 19.4, 20.4, "ez"],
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
const DRIFT = { ax: 26, fx: 3, px: 0.6, ay: 20, fy: 5, py: 1.9, az: 0.05, fz: 4, pz: 2.6 };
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
  [3.4, 2],
  [6.6, 3],
  [8.6, 4],
  [13.0, 5],
  [18.4, 1],
]; // [time, caption id]; the last one returns to the first caption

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
  // the captions tell the truth about what is on screen
  const within = (a, b, c, d) => a >= c && b <= d;
  // caption 2 (seal-in): the motor runs and START is released the whole time it is up
  for (let t = 3.8; t < 6.6; t += 0.02)
    if (!(Qout(t) === 1 && rawS(t) === 0)) fail("caption 2 needs Q = 1 and START released at " + t);
  // caption 3 (STOP opens the rung): the caught STOP press and the output going off are both inside it
  if (!within(...PRESS.stop[0], 6.6, 8.6) || !QEV.some(([t, s]) => s < 0 && t > 6.6 && t < 8.6))
    fail("caption 3 must hold the caught STOP");
  // caption 4 (snapshots): a missed START and a caught START
  if (!within(...PRESS.start[1], 8.6, 13.0) || !within(...PRESS.start[2], 8.6, 13.0))
    fail("caption 4 must hold the missed and the caught START");
  // caption 5 (a short press is missed): the missed STOP and the caught STOP
  if (!within(...PRESS.stop[1], 13.0, 18.4) || !within(...PRESS.stop[2], 13.0, 18.4))
    fail("caption 5 must hold the missed and the caught STOP");
  // the swaps never fall inside a press or on an output change
  for (const [sw] of SWAPS) {
    for (const [a, b] of [...PRESS.start, ...PRESS.stop])
      if (sw > a - 0.3 && sw < b + 0.3) fail("a caption swap falls on a press at " + sw);
    for (const [t] of QEV)
      if (Math.abs(t - sw) < 0.5) fail("a caption swap falls on an output change at " + sw);
  }
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; every caption holds exactly the events it names",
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
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{THE PLC SCAN CYCLE}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("A LATCHING RUNG, SCAN BY SCAN")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("START IMAGE"), C.white),
  lab("lSg", 540, 1138, 290, 24, it("STOP IMAGE"), C.white),
  lab("lMg", 840, 1138, 290, 24, it("MOTOR OUTPUT"), C.white),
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
    c: [it("ONE RUNG, ASKED EVERY SCAN"), C.red, 40],
    f: ["Q_{0.0}=(I_{0.0}+Q_{0.0})\\,\\overline{I_{0.1}}", 46],
    b: [it("THE RUNG IS A YES-OR-NO QUESTION"), it("(START OR MOTOR) AND NOT STOP")],
  },
  2: {
    c: [it("THE COIL HOLDS ITSELF: SEAL-IN"), C.blue, 38],
    f: ["I_{0.0}=0,\\ Q_{0.0}=1\\ \\Rightarrow\\ Q_{0.0}=1", 44],
    b: [
      it("THE ") + "Q_{0.0}" + it(" CONTACT KEEPS THE RUNG CLOSED"),
      it("START RELEASED, MOTOR STILL ON"),
    ],
  },
  3: {
    c: [it("STOP OPENS THE RUNG"), C.red, 40],
    f: ["I_{0.1}=1\\ \\Rightarrow\\ Q_{0.0}=0", 46],
    b: [it("THE NC STOP CONTACT OPENS THE RUNG"), it("THE SEAL-IN BREAKS: MOTOR OFF")],
  },
  4: {
    c: [it("INPUTS ARE SNAPSHOTS, ONE PER SCAN"), C.purple, 36],
    f: ["I_k=I(kT)", 52],
    b: [it("THE INPUTS ARE COPIED ONCE PER SCAN"), it("REAL SCANS ARE MS, SHOWN SLOW")],
  },
  5: {
    c: [it("A PRESS SHORTER THAN A SCAN IS MISSED"), C.red, 36],
    f: ["t_p<T\\ \\Rightarrow\\ I_k=0", 50],
    b: [it("A STOP PRESSED BETWEEN TWO SNAPSHOTS"), it("NEVER REACHES THE PROGRAM")],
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
// the notes of the sound: output changes (on: a rising pair, off: a falling pair) and the missed presses (a muted note when the short press ends)
const MISS = [PRESS.start[1][1], PRESS.stop[1][1]];
{
  const bells = CUES.map((c) => c[0]);
  for (const te of [...QEV.map((q) => q[0]), ...MISS]) {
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
  JSON.stringify({ dur: DUR, TS, QEV, MISS, swaps: SWAPS, cues: CUES }),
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
  TS,
  PRESS,
  OMEGA,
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
<title>PLC Scan</title>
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
