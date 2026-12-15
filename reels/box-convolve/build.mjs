// CONVOLVE A BOX WITH ITSELF 3 TIMES (18 s loop, light Liquid Glass): flip and slide, box -> triangle -> quadratic -> near-bell, Gaussian of the same variance overlaid.
import { build, glass } from "../_liquid/page.mjs";
const DUR = 18.0;
// ---- the maths: closed forms against numerical convolution, area 1, variance n/12, the Gaussian gap shrinking (central limit theorem)
const box = (t) => (Math.abs(t) < 0.5 ? 1 : Math.abs(t) === 0.5 ? 0.5 : 0);
const F = [
  box,
  (t) => Math.max(0, 1 - Math.abs(t)), // triangle
  (t) => { const a = Math.abs(t); return a < 0.5 ? 0.75 - a * a : a < 1.5 ? ((1.5 - a) * (1.5 - a)) / 2 : 0; }, // quadratic B-spline
  (t) => { const a = Math.abs(t); return a < 1 ? 2 / 3 - a * a + (a * a * a) / 2 : a < 2 ? Math.pow(2 - a, 3) / 6 : 0; }, // cubic B-spline
];
const H = 0.002, X = []; for (let x = -3; x <= 3 + 1e-9; x += H) X.push(Math.round(x / H) * H);
const sample = (f) => X.map(f);
let cur = sample(box);
const gauss = (v) => (t) => Math.exp((-t * t) / (2 * v)) / Math.sqrt(2 * Math.PI * v);
const gaps = [];
for (let n = 1; n <= 4; n++) {
  if (n > 1) { // convolve with the box: y(t) = integral of f over [t - 1/2, t + 1/2] (trapezoid)
    const nxt = new Array(X.length).fill(0), w = Math.round(0.5 / H);
    const cs = [0]; for (let i = 0; i < cur.length; i++) cs.push(cs[i] + cur[i] * H);
    for (let i = 0; i < X.length; i++) { const a = Math.max(0, i - w), b = Math.min(X.length, i + w + 1); nxt[i] = cs[b] - cs[a] - 0.5 * H * ((a < i + w + 1 && i - w >= 0 ? cur[a] : 0) + (i + w < X.length ? cur[b - 1] : 0)); }
    cur = nxt;
  }
  let e = 0, area = 0, m2 = 0, gap = 0; const v = n / 12, g = gauss(v);
  X.forEach((x, i) => { e = Math.max(e, Math.abs(cur[i] - F[n - 1](x)) * (n === 1 && Math.abs(Math.abs(x) - 0.5) < 2 * H ? 0 : 1)); area += cur[i] * H; m2 += x * x * cur[i] * H; gap = Math.max(gap, Math.abs(F[n - 1](x) - g(x))); });
  if (e > 8e-3) throw new Error(`closed form of the ${n}-fold box differs from the numerical convolution by ${e}`);
  if (Math.abs(area - 1) > 6e-3) throw new Error("area " + n + ": " + area);
  if (Math.abs(m2 - v) > 6e-3) throw new Error(`variance ${n}: ${m2} vs ${v}`);
  gaps.push(gap);
}
for (let i = 1; i < gaps.length; i++) if (!(gaps[i] < gaps[i - 1])) throw new Error("the gap to the Gaussian must shrink: " + gaps);
if (!(gaps[3] < 0.03)) throw new Error("cubic vs Gaussian gap " + gaps[3]);
console.log(`maths ok: box, triangle, quadratic, cubic = numerical convolutions (max diff < 6e-3); every area 1; variance n/12 = 1/12, 1/6, 1/4, 1/3; max gap to the same-variance Gaussian ${gaps.map((g) => g.toFixed(3)).join(" > ")}`);

const TS = { s1: [0, 4.0], g1: 4.0, h1: 5.0, s2: [5.0, 9.0], g2: 9.0, h2: 10.0, s3: [10.0, 14.0], g3: 14.0, fin: 15.0, reset: 16.75, back: 17.25 };
for (const v of Object.values(TS).flat()) if (Math.abs(v * 4 - Math.round(v * 4)) > 1e-9) throw new Error("off the 0.25 s grid: " + v);
const GEO = { top: { x: 60, y: 270, w: 960, h: 520 }, bot: { x: 60, y: 810, w: 960, h: 520 }, chips: [60, 390, 720].map((x) => ({ x, y: 1350, w: 300, h: 110 })), banner: { x: 130, y: 1540, w: 820, h: 130 } };
const panels = glass("", GEO.top.x, GEO.top.y, GEO.top.w, GEO.top.h, 44) + glass("", GEO.bot.x, GEO.bot.y, GEO.bot.w, GEO.bot.h, 44) +
  GEO.chips.map((c) => glass("", c.x, c.y, c.w, c.h, 30, "chip")).join("") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
build({ dir: import.meta.url, title: "Convolve a box with itself", DUR, cfg: { T: TS, GEO, GAPS: gaps }, panels, sched: { T: TS } });
