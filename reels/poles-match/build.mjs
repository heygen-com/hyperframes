// MATCH THE POLES TO THE STEP RESPONSE (18 s loop, light Liquid Glass).   node build.mjs  ->  index.html + dist/ (vendored GSAP, fonts)
// Three pole sets (A = -0.5 +- j3, B = -2 +- j2, C = real -1 and -3), every system with DC gain 1; three step responses drawn live, shuffled 1 = C, 2 = A, 3 = B.
import fs from "node:fs";
import { C, BT, glass, css, ORBS } from "../_liquid/lib.mjs";
const W = 1080, H = 1920, DUR = 18.0;

// ------------------------------------------------------------------ the maths, checked by integrating the differential equations
const POLES = { A: [[-0.5, 3], [-0.5, -3]], B: [[-2, 2], [-2, -2]], C: [[-1, 0], [-3, 0]] };
const closed = {
  A: (t) => 1 - Math.exp(-0.5 * t) * (Math.cos(3 * t) + (0.5 / 3) * Math.sin(3 * t)),
  B: (t) => 1 - Math.exp(-2 * t) * (Math.cos(2 * t) + 1 * Math.sin(2 * t)),
  C: (t) => 1 - 1.5 * Math.exp(-t) + 0.5 * Math.exp(-3 * t),
};
const coef = (k) => { const [p, q] = POLES[k]; return p[1] === 0 ? [-(p[0] + q[0]), p[0] * q[0]] : [-2 * p[0], p[0] * p[0] + p[1] * p[1]]; };
// y'' + a y' + b y = b u  (unit DC gain), u = 1 from t = 0
function simulate(a, b, T, dt = 1e-4) {
  let y = 0, v = 0, t = 0, out = [];
  const f = (y_, v_) => [v_, b * 1 - a * v_ - b * y_];
  for (let i = 0; i <= Math.round(T / dt); i++) {
    if (i % 100 === 0) out.push([i * dt, y]);
    const k1 = f(y, v), k2 = f(y + 0.5 * dt * k1[0], v + 0.5 * dt * k1[1]), k3 = f(y + 0.5 * dt * k2[0], v + 0.5 * dt * k2[1]), k4 = f(y + dt * k3[0], v + dt * k3[1]);
    y += (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); v += (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
  }
  return out;
}
const info = {};
for (const k of ["A", "B", "C"]) {
  const [a, b] = coef(k);
  const sim = simulate(a, b, 8);
  let err = 0, pk = 0;
  for (const [t, y] of sim) { err = Math.max(err, Math.abs(y - closed[k](t))); pk = Math.max(pk, y); }
  if (err > 2e-4) throw new Error(`closed form of ${k} differs from the integrated ODE by ${err}`);
  info[k] = { a, b, peak: pk, os: pk - 1, final: sim[sim.length - 1][1] };
}
// poles are the roots of s^2 + a s + b
for (const k of ["A", "B"]) { const [a, b] = coef(k); const re = -a / 2, im = Math.sqrt(b - a * a / 4); if (Math.abs(re - POLES[k][0][0]) > 1e-12 || Math.abs(im - POLES[k][0][1]) > 1e-12) throw new Error("poles " + k); }
const near = (x, y, tol, w) => { if (Math.abs(x - y) > tol) throw new Error(`${w}: ${x} vs ${y}`); };
near(info.A.os, Math.exp(-Math.PI * 0.5 / 3), 2e-3, "overshoot A (59.2 %)");
near(info.B.os, Math.exp(-Math.PI), 2e-3, "overshoot B (4.3 %)");
if (info.C.os > 1e-6) throw new Error("C must not overshoot");
const zeta = (k) => info[k].a / (2 * Math.sqrt(info[k].b));
near(zeta("B"), Math.SQRT1_2, 1e-12, "zeta B = 0.707");
for (const k of ["A", "B", "C"]) near(info[k].final, 1, 2e-2, "DC gain " + k);
const SHUFFLE = { 1: "C", 2: "A", 3: "B" }; // curve number -> pole set
console.log(`maths ok: A overshoot ${(100 * info.A.os).toFixed(1)} % (zeta ${zeta("A").toFixed(3)}), B ${(100 * info.B.os).toFixed(1)} % (zeta ${zeta("B").toFixed(3)}), C none; closed forms = ODE; DC gain 1; answer A-2 B-3 C-1`);

// ------------------------------------------------------------------ the schedule (all on the 0.25 s grid of the 120 bpm groove)
const T = { swapLock: 2.75, digits: [3, 4, 5, 6, 7], lock: 8.0, rev: { A: 8.5, B: 10.5, C: 12.5 }, sum: 14.5, reset: 16.75, swapBack: 17.0 };
const GEO = {
  plane: { x: 60, y: 270, w: 960, h: 470 }, curves: [770, 1052, 1334].map((y) => ({ x: 60, y, w: 960, h: 262 })),
  banner: { x: 130, y: 1640, w: 820, h: 120 }, origin: [410, 505], k: 64,
};
fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./assets/sched.json", import.meta.url), JSON.stringify({ dur: DUR, T }));

// ------------------------------------------------------------------ the page
const panels =
  glass("", GEO.plane.x, GEO.plane.y, GEO.plane.w, GEO.plane.h, 44) +
  GEO.curves.map((c) => glass("", c.x, c.y, c.w, c.h, 40, "chip")).join("") +
  glass("", 60, 56, 960, 186, 44, "chip") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = { DUR, T, GEO, POLES, SHUFFLE, COL: C, BT };
const orbDivs = [
  ["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"],
].map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${W}, height=${H}"><title>Match the poles</title>
<style>${css(W, H)}#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}</style></head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
<div id="orbs" data-layout-ignore>${ORBS(W, H).split("\n").map((l, i) => l.replace('class="orb"', `class="orb" id="o${i + 1}"`)).join("\n")}
${orbDivs}</div>
${panels}
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>window.__CFG = ${JSON.stringify(CFG)};
${anim}</script></body></html>
`;
}
fs.writeFileSync(new URL("./index.html", import.meta.url), page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"));
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./dist/index.html", import.meta.url), page("vendor/gsap/gsap.min.js"));
fs.cpSync(new URL("../_liquid/vendor/gsap/", import.meta.url), new URL("./dist/vendor/gsap/", import.meta.url), { recursive: true });
fs.cpSync(new URL("../_liquid/fonts/", import.meta.url), new URL("./dist/assets/fonts/", import.meta.url), { recursive: true });
fs.cpSync(new URL("../_liquid/fonts/", import.meta.url), new URL("./assets/fonts/", import.meta.url), { recursive: true });
if (fs.existsSync(new URL("./assets/sfx.wav", import.meta.url))) fs.copyFileSync(new URL("./assets/sfx.wav", import.meta.url), new URL("./dist/assets/sfx.wav", import.meta.url));
fs.copyFileSync(new URL("./assets/sched.json", import.meta.url), new URL("./dist/assets/sched.json", import.meta.url));
console.log("built index.html + dist/");
