// HOW A 3-PHASE SQUIRREL-CAGE INDUCTION MOTOR WORKS, IN 3D (30.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP and the 3D engine vendored, for offline render)
// The motor is shown assembled, taken apart (end shields, frame, stator with its three windings, rotor core, cage of bars and end rings, shaft),
// put back without the housing, and then run: the three phase currents i_k = cos(w t - alpha_k) (alpha = 0, 120, 240 degrees) flow in 12 slots,
// their fields add up to one field of constant size 3/2 that turns at w (the build checks it against the slot currents), the field sweeps the 20 bars
// (emf and current i_b = cos(theta_f - theta_b), force ~ i_b B >= 0, the sum over the bars is constant = N/2), and the rotor, which has to lag, makes
// 14 turns while the field makes 15 (slip 1/15). Everything is a closed-form function of the wrapped time: the film is exactly periodic.
// The shared maths is in maths.js (asserted here, drawn in the page). The 3D scene is three.js, bundled to vendor/three/three.iife.js by build.sh.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;
const mathsSrc = fs.readFileSync(new URL("./maths.js", import.meta.url), "utf8");
const MM = new Function(mathsSrc + "; return MM;")();

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = MM.DUR;
const TAU2 = 2 * Math.PI;

(function assertMaths() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296) * MM.DUR;
  // the three currents: 120 degrees apart, sum zero
  for (let n = 0; n < 200; n++) {
    const t = rnd();
    near(MM.iPh(t, 0) + MM.iPh(t, 1) + MM.iPh(t, 2), 0, 1e-12, "i_a + i_b + i_c = 0");
  }
  // 12 slots: every slot belongs to one phase and one side; each phase has 2 + slots and 2 - slots, the - side 180 degrees from the + side
  const cnt = [0, 0, 0].map(() => ({ p: 0, m: 0 }));
  MM.SLOT.forEach((s, j) => {
    if (!s) fail("slot " + j + " has no phase");
    if (s.sign > 0) cnt[s.phase].p++;
    else cnt[s.phase].m++;
    const mate = MM.SLOT[(j + 6) % 12];
    if (!(mate.phase === s.phase && mate.sign === -s.sign))
      fail("slot " + j + ": the coil side 180 degrees away is not its return");
  });
  cnt.forEach((c, k) => {
    if (!(c.p === 2 && c.m === 2)) fail("phase " + k + " slot count");
  });
  // the field of the 12 slot currents: constant size, direction = w t
  let m0 = null;
  for (let n = 0; n < 300; n++) {
    const t = rnd();
    const [u, v] = MM.fieldFromSlots(t);
    const mag = Math.hypot(u, v);
    if (m0 === null) m0 = mag;
    near(mag, m0, 1e-9, "the field of the slot currents has constant size");
    near(Math.abs(MM.angDiff(Math.atan2(v, u), MM.thetaF(t))), 0, 1e-9, "the field points at w t");
  }
  // the sinusoidal gap flux density: B(theta, t) = (3/2) cos(theta - w t)
  for (let n = 0; n < 300; n++) {
    const t = rnd(),
      th = rnd() * 0.17;
    near(
      MM.Bgap(t, th),
      1.5 * Math.cos(th - MM.thetaF(t)),
      1e-12,
      "B(theta, t) = 3/2 cos(theta - w t)",
    );
  }
  // the cage: current follows the field it meets, the pattern turns with the field; torque is constant
  const NB = MM.NBAR;
  for (let n = 0; n < 200; n++) {
    const t = rnd();
    let sI = 0,
      sF = 0;
    for (let b = 0; b < NB; b++) {
      sI += MM.iBar(t, b);
      sF += MM.fBar(t, b);
      const th0 = ((b + 0.5) * TAU2) / NB;
      near(
        MM.iBar(t, b),
        Math.cos((MM.WS - MM.WR) * MM.wrap(t) - th0),
        1e-12,
        "bar current oscillates at the slip frequency in the rotor frame",
      );
      if (MM.fBar(t, b) < -1e-15) fail("a bar is pushed backwards");
    }
    near(sI, 0, 1e-12, "bar currents sum to zero");
    near(sF, NB / 2, 1e-12, "the torque (sum of i_b B) is constant");
  }
  // speeds and slip
  near(MM.NFIELD, 15, 1e-12, "15 field turns in the film");
  near(MM.WS * MM.DUR, TAU2 * 15, 1e-9, "the field makes whole turns");
  near(MM.WR * MM.DUR, TAU2 * 14, 1e-9, "the rotor makes whole turns");
  near(
    (MM.WS * MM.DUR - MM.WR * MM.DUR) / TAU2,
    1,
    1e-9,
    "the field laps the rotor once in the film",
  );
  near(MM.SLIP, 1 / 15, 1e-12, "slip = 1/15");
  near(MM.NS_RPM, 3000, 1e-12, "ns = 120 f / p = 3000 rpm");
  near(MM.N_RPM, (3000 * 14) / 15, 1e-9, "n = ns (1 - s)");
  // closure
  const p0 = MM.parts(0),
    p1 = MM.parts(DUR);
  for (const k of Object.keys(p0)) near(p0[k], p1[k], 1e-12, "the parts close: " + k);
  for (const k of Object.keys(p0)) near(p0[k], 0, 1e-12, "assembled at the start: " + k);
  for (let b = 0; b < NB; b++)
    near(Math.cos(MM.barAngle(0, b)), Math.cos(MM.barAngle(DUR, b)), 1e-9, "the rotor closes");
  // no part passes through another: sorted y extents of the shells
  const overlap = (a, b) => a[0] < b[1] - 1e-9 && b[0] < a[1] - 1e-9;
  for (let t = 0.5; t < DUR - 0.4; t += 0.05) {
    const e = MM.extents(t);
    const asm = t >= 27.2 || t <= 0.5 + 1e-9;
    if (!asm) {
      const names = ["top", "frame", "stator", "rotor", "bot"];
      for (let i = 0; i < names.length; i++)
        for (let j = i + 1; j < names.length; j++) {
          const a = names[i],
            b = names[j];
          // the rotor sits inside the stator when it is home (t >= 18.6): that is the design
          if (a === "stator" && b === "rotor" && MM.parts(t).rotorDy > -1.03) continue;
          // the frame wraps the stator and the rotor while they go in and out of it
          const nest = ["frame", "stator", "rotor"];
          if (nest.includes(a) && nest.includes(b) && (t < 2.1 || t > 24.8)) continue;
          if (overlap(e[a], e[b])) fail(`${a} and ${b} overlap at t = ${t.toFixed(2)}`);
        }
    }
  }
  // the housing is far away while the motor runs, and the rotor is home
  for (let t = 12.1; t <= 24.3; t += 0.05) {
    const p = MM.parts(t);
    if (!(p.top > 3 && p.bot < -3 && p.frame > 2.5))
      fail("the housing should be out of the way while it runs: t = " + t);
    if (
      !(
        Math.abs(p.rotorDy) < 1e-9 &&
        Math.abs(p.cageDx) < 1e-9 &&
        Math.abs(p.coreDx) < 1e-9 &&
        Math.abs(p.shaftDy) < 1e-9
      )
    )
      fail("the rotor is home while it runs: t = " + t);
  }
  console.log(
    "maths ok: i_a+i_b+i_c=0; the 12 slot currents give a field of constant size pointing at w t; B(theta,t)=3/2 cos(theta-w t); bar currents follow i_b=cos(theta_f-theta_b), torque constant N/2=" +
      NB / 2 +
      "; slip 1/15 (ns " +
      MM.NS_RPM +
      " rpm, n " +
      MM.N_RPM.toFixed(0) +
      " rpm); no part passes through another; the loop closes",
  );
})();

// ------------------------------------------------------------------ the camera and the stages
const cam = MM.camera;
const SWAPS = MM.SWAPS;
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
  for (let i = 0; i < 5; i++)
    near(
      (cam(eps)[i] - cam(0)[i]) / eps,
      (cam(DUR)[i] - cam(DUR - eps)[i]) / eps,
      1e-3,
      "same slope",
    );
  for (const [p, t0, t1] of MM.HOLDS) {
    if (t1 - t0 < 0.25 && !(t0 === 0 || t1 === DUR)) fail(`the hold at ${p} is too short`);
    for (let t = t0; t <= t1 - 1e-9; t += 0.05)
      MM.baseCam(t).forEach((v, i) =>
        near(v, MM.POSES[p][i], 1e-12, "the base camera is flat in the hold at " + p),
      );
  }
  // camera speed in screen terms: the position of the target-relative camera, in world units per frame, and the angles
  let vmin = 1e9,
    vmax = 0;
  const pos = (t) => {
    const [az, el, d, ty] = cam(t),
      a = (az * Math.PI) / 180,
      e = (el * Math.PI) / 180;
    return [d * Math.cos(e) * Math.sin(a), ty + d * Math.sin(e), d * Math.cos(e) * Math.cos(a)];
  };
  for (let i = 0; i < DUR * 60; i++) {
    const a = pos(i / 60),
      b = pos((i + 1) / 60);
    const v = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    vmin = Math.min(vmin, v);
    vmax = Math.max(vmax, v);
  }
  // top-down the position barely moves but the picture turns (azimuth drift), so the floor is lower
  if (!(vmin > 0.0004)) fail("the camera is nearly still somewhere: " + vmin + " units per frame");
  if (!(vmax < 0.2)) fail("the camera moves too fast: " + vmax + " units per frame");
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[SWAPS.length - 1][1] !== 1) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8) fail("the last swap leaves no time to settle");
  // each overlay sits inside the caption that names it
  const st = Object.fromEntries(
    SWAPS.map(([t, g], i) => [g, [t, i + 1 < SWAPS.length ? SWAPS[i + 1][0] : DUR]]),
  );
  const inside = (w, gs, what) => {
    const a = st[gs[0]][0] + 0.2 - 1e-9,
      b = st[gs[gs.length - 1]][1] + 1e-9;
    if (!(w[0] >= a && w[1] <= b)) fail("the overlay " + what + " is outside its caption");
  };
  const W = MM.WIN;
  inside(W.parts, [2], "parts");
  inside(W.stator, [3], "stator");
  inside(W.rotor, [4], "rotor");
  inside(W.noconn, [5], "no connection");
  inside(W.scope, [6, 7, 8, 9, 10], "scope");
  inside(W.ph, [6], "phases");
  inside(W.axes, [7], "axes");
  inside(W.rotf, [8], "rotating field");
  inside(W.bars, [9], "bars");
  inside(W.force, [10], "force");
  inside(W.slip, [11], "slip");
  console.log(
    "film ok: camera closes and never stops (" +
      vmin.toFixed(3) +
      " .. " +
      vmax.toFixed(3) +
      " units per frame); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; every overlay sits inside the caption that names it",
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
const PA = [90, 318, 900, 812]; // the 3D window
const PB = [90, 1142, 900, 118]; // the three readouts
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 52, color: C.red, html: tx("\\textbf{\\textit{INDUCTION MOTOR}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("THE SQUIRREL CAGE, IN 3D")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1166, 290, 24, "n_s" + it(" FIELD SPEED"), C.white),
  lab("lSg", 540, 1166, 290, 24, "n" + it(" ROTOR SPEED"), C.red),
  lab("lMg", 840, 1166, 290, 24, "s" + it(" SLIP"), C.purple),
].join("\n");

// ------------------------------------------------------------------ the captions of the stages (the first is on screen in the first frame)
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
    c: [it("A 3-PHASE SQUIRREL-CAGE INDUCTION MOTOR"), C.red, 31],
    f: ["n_s=\\frac{120\\,f}{p}", 54],
    b: [it("THE WORKHORSE OF INDUSTRY"), it("NO BRUSHES, NO ROTOR WIRES")],
  },
  2: {
    c: [it("FIRST, TAKE IT APART"), C.blue, 34],
    f: [it("STATOR") + "\\ +\\ " + it("ROTOR"), 50],
    b: [it("A FIXED STATOR AROUND A SPINNING ROTOR"), it("THE REST IS HOUSING AND BEARINGS")],
  },
  3: {
    c: [it("THE STATOR: IRON CORE AND THREE WINDINGS"), C.purple, 31],
    f: ["\\alpha_k=0^{\\circ},\\ 120^{\\circ},\\ 240^{\\circ}", 50],
    b: [it("TWELVE SLOTS HOLD THE COILS OF ") + "a, b, c", it("EACH PHASE HAS TWO SIDES")],
  },
  4: {
    c: [it("THE ROTOR: BARS SHORTED BY TWO END RINGS"), C.red, 31],
    f: ["N_b=20", 56],
    b: [it("A CAGE OF BARS CLOSED BY END RINGS"), it("EVERY BAR PAIR IS A SHORTED LOOP")],
  },
  5: {
    c: [it("NO WIRES TO THE ROTOR: IT IS INDUCED"), C.blue, 32],
    f: ["e=-\\frac{d\\Phi}{dt}", 54],
    b: [it("THE STATOR FIELD INDUCES THE ROTOR CURRENT"), it("SHORTED-SECONDARY TRANSFORMER")],
  },
  6: {
    c: [it("THREE CURRENTS, ") + "120^{\\circ}" + it(" APART"), C.purple, 34],
    f: ["i_k=I_m\\cos(\\omega t-\\alpha_k)", 50],
    b: [it("EACH PHASE PEAKS A THIRD OF A CYCLE LATER"), it("50 HZ SHOWN 100 TIMES SLOWER")],
  },
  7: {
    c: [it("ONE WINDING ALONE ONLY PULSATES"), C.red, 34],
    f: ["B_k=i_k\\cos(\\theta-\\alpha_k)", 52],
    b: [it("ITS FIELD STAYS ON ITS OWN AXIS"), it("IT GROWS, SHRINKS AND FLIPS")],
  },
  8: {
    c: [it("ADD THE THREE: ONE ROTATING FIELD"), C.blue, 34],
    f: ["B=\\tfrac{3}{2}B_m\\cos(\\theta-\\omega t)", 50],
    b: [it("CONSTANT SIZE, TURNING AT ") + "n_s", it("50 HZ, 2 POLES: 3000 RPM")],
  },
  9: {
    c: [it("THE FIELD SWEEPS PAST THE BARS"), C.purple, 34],
    f: ["e=B\\,l\\,v_{rel}", 56],
    b: [it("MOVING FLUX INDUCES A VOLTAGE IN EACH BAR"), it("THE CAGE TURNS IT INTO CURRENT")],
  },
  10: {
    c: [it("CURRENT IN A FIELD GIVES FORCE: TORQUE"), C.red, 32],
    f: ["F=i\\,l\\,B,\\ \\ \\ T=\\sum F\\,r", 50],
    b: [it("EVERY BAR IS PUSHED THE SAME WAY"), it("THE ROTOR FOLLOWS THE FIELD")],
  },
  11: {
    c: [it("SLIP: THE ROTOR ALWAYS LAGS THE FIELD"), C.blue, 33],
    f: ["s=\\frac{n_s-n}{n_s}=\\frac{1}{15}", 48],
    b: [it("AT ") + "n=n_s" + it(" THE BARS SEE NO CHANGE"), it("NO EMF, NO CURRENT, NO TORQUE")],
  },
};
const GS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const counters = GS.map((g) => mkC("cn" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== 1)).join(
  "",
);
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== 1)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === 1 ? 1 : 0)).join("\n");
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#cn" + g]);
}
// the notes of the sound: a rotating arpeggio (one note at the peak of each phase current: a, b, c), and soft chimes where parts move
const r05 = (x) => Math.round(x * 20) / 20;
const NOTES = [];
{
  const cues = CUES.map((c) => c[0]);
  const ok = (te) =>
    te > 0.25 &&
    te < DUR - 0.25 &&
    !cues.some((b) => Math.abs(b - te) < 0.25) &&
    !NOTES.some(([x]) => Math.abs(x - te) < 0.25);
  const chimes = [
    [1.4, 3],
    [1.8, 4],
    [2.2, 5],
    [4.7, 6],
    [7.6, 7],
    [10.6, 8],
    [11.4, 9],
    [25.0, 3],
    [25.6, 4],
  ];
  for (const [te, i] of chimes) if (ok(r05(te))) NOTES.push([r05(te), i]);
  for (let m = 0; m < 16; m++)
    for (let k = 0; k < 3; k++) {
      const te = r05(((MM.ALPHA[k] / TAU2 + m) * 1) / MM.F_SHOWN);
      if (te >= 13.0 && te <= 23.6 && ok(te)) NOTES.push([te, k]);
    }
  NOTES.sort((a, b) => a[0] - b[0]);
  if (NOTES.length < 18) throw new Error("too few notes: " + NOTES.length);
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
  JSON.stringify({ dur: DUR, NOTES, swaps: SWAPS, cues: CUES }),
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
#gl{position:absolute;left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px;border-radius:28px}
#banner{position:absolute;left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px;border-radius:24px;background:rgba(255,0,68,.08);border:2px solid rgba(255,0,68,.55)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, SWAPS, CUES, PA, PB };
function page(gsapSrc, threeSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Induction Motor</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
<div class="panel" style="left:${PB[0]}px;top:${PB[1]}px;width:${PB[2]}px;height:${PB[3]}px"></div>
<canvas id="gl" data-layout-allow-overflow data-layout-ignore></canvas>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
${counters}
${formulas}
${banner}
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script src="${threeSrc}"></script>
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
  page(
    "https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js",
    "vendor/three/three.iife.js",
  ),
);
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./dist/index.html", import.meta.url),
  page("vendor/gsap/gsap.min.js", "vendor/three/three.iife.js"),
);
fs.cpSync(
  new URL("./vendor/gsap/", import.meta.url),
  new URL("./dist/vendor/gsap/", import.meta.url),
  { recursive: true },
);
fs.mkdirSync(new URL("./dist/vendor/three/", import.meta.url), { recursive: true });
fs.copyFileSync(
  new URL("./vendor/three/three.iife.js", import.meta.url),
  new URL("./dist/vendor/three/three.iife.js", import.meta.url),
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
