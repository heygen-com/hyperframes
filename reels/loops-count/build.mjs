// COUNT THE NON-TOUCHING LOOPS (18 s loop): cascade SFG with 3 self-loops; Delta = 1 - sum L + sum LiLj - L1L2L3, built live.
import { build, glass } from "../_liquid/page.mjs";
const DUR = 18.0;
// ---- exact maths (rationals via BigInt are overkill: all values are integers)
const L = [-1, -2, -3], g = [2, 3, 2, 1];
const sumL = L.reduce((a, b) => a + b, 0);
const pairs = [[0, 1], [0, 2], [1, 2]].map(([i, j]) => L[i] * L[j]);
const sumP = pairs.reduce((a, b) => a + b, 0), trip = L[0] * L[1] * L[2];
const Delta = 1 - sumL + sumP - trip, P = g.reduce((a, b) => a * b, 1);
// cross-check with Delta = prod(1 - Li) (valid because every pair of self-loops on distinct nodes is non-touching) and a node-equation solve
const prod = L.reduce((a, l) => a * (1 - l), 1);
// node equations: x1 = g1 R + L1 x1 ; x2 = g2 x1 + L2 x2 ; x3 = g3 x2 + L3 x3 ; C = g4 x3  (R = 1)
const x1 = g[0] / (1 - L[0]), x2 = (g[1] * x1) / (1 - L[1]), x3 = (g[2] * x2) / (1 - L[2]), C = g[3] * x3;
if (sumL !== -6 || pairs.join() !== "2,3,6" || sumP !== 11 || trip !== -6 || Delta !== 24 || prod !== 24 || P !== 12 || Math.abs(C - P / Delta) > 1e-12 || Math.abs(C - 0.5) > 1e-12) throw new Error("maths mismatch");
console.log("maths ok: sumL=-6, pairs 2+3+6=11, triple -6, Delta=1+6+11+6=24=prod(1-Li); P=12, T=12/24=1/2 (node solve agrees)");
const T = { l: [0.5, 1.5, 2.5], p: [5.0, 6.5, 8.0], tr: 10.0, d: 12.0, t: 14.5, reset: 16.75, back: 17.25 };
for (const v of [...T.l, ...T.p, T.tr, T.d, T.t, T.reset, T.back]) if (Math.abs(v * 4 - Math.round(v * 4)) > 1e-9) throw new Error("off grid " + v);
const GEO = { top: { x: 60, y: 270, w: 960, h: 520 }, bot: { x: 60, y: 810, w: 960, h: 520 }, chips: [60, 390, 720].map((x) => ({ x, y: 1350, w: 300, h: 110 })), banner: { x: 130, y: 1540, w: 820, h: 130 } };
const panels = glass("", GEO.top.x, GEO.top.y, GEO.top.w, GEO.top.h, 44) + glass("", GEO.bot.x, GEO.bot.y, GEO.bot.w, GEO.bot.h, 44) +
  GEO.chips.map((c) => glass("", c.x, c.y, c.w, c.h, 30, "chip")).join("") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
build({ dir: import.meta.url, title: "Count the non-touching loops", DUR, cfg: { T, GEO, L, g }, panels, sched: { T } });
