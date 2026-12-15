// COUNT THE NON-TOUCHING LOOPS v2 (20 s loop): four loops, L1 and L2 share a node; every pair / triple / quad is checked, then Delta and T = P/Delta.
import { build, glass } from "../_liquid/page.mjs";
const DUR = 20.0;
// ---- the graph: R -> x1 -> x2 -> x3 -> x4 -> C, forward gains g; loops: L1 self at x1, L2 = x1->x2 forward (2) with back branch x2->x1 (-1), L3 self at x3, L4 self at x4
const g = [2, 2, 2, 2, 1], f21 = -1;
const L = [-1, g[1] * f21, -1, -3];             // L1 = -1, L2 = 2*(-1) = -2, L3 = -1, L4 = -3
const NODES = [[1], [1, 2], [3], [4]];             // nodes each loop passes through
const touch = (a, b) => a.some((n) => b.includes(n));
const subsets = (k) => { const out = []; const rec = (s, cur) => { if (cur.length === k) { out.push(cur); return; } for (let i = s; i < 4; i++) rec(i + 1, [...cur, i]); }; rec(0, []); return out; };
const nonTouching = (S) => S.every((a, i) => S.every((b, j) => j <= i || !touch(NODES[a], NODES[b])));
const PAIRS = subsets(2), TRIPS = subsets(3), QUAD = subsets(4)[0];
const OKP = PAIRS.map(nonTouching), OKT = TRIPS.map(nonTouching), OKQ = nonTouching(QUAD);
const prod = (S) => S.reduce((a, i) => a * L[i], 1);
const sP = PAIRS.filter((_, k) => OKP[k]).reduce((a, S) => a + prod(S), 0), sT = TRIPS.filter((_, k) => OKT[k]).reduce((a, S) => a + prod(S), 0);
const sL = L.reduce((a, b) => a + b, 0), sQ = OKQ ? prod(QUAD) : 0;
const Delta = 1 - sL + sP - sT + sQ, P = g.reduce((a, b) => a * b, 1);
// cross-checks: factorised Delta, and the node equations solved directly (R = 1)
const factor = (1 - L[2]) * (1 - L[3]) * (1 - L[0] - L[1]);
const x1 = g[0] / (1 - L[0] - L[1]), x2 = g[1] * x1, x3 = (g[2] * x2) / (1 - L[2]), x4 = (g[3] * x3) / (1 - L[3]), C = g[4] * x4;
if (PAIRS.map((S) => S.join("")).join() !== "01,02,03,12,13,23" || OKP.join() !== "false,true,true,true,true,true" || OKT.join() !== "false,false,true,true" || OKQ !== false) throw new Error("touching pattern");
if (sL !== -7 || sP !== 15 || sT !== -9 || sQ !== 0 || Delta !== 32 || factor !== 32 || P !== 16 || Math.abs(C - P / Delta) > 1e-12 || Math.abs(C - 0.5) > 1e-12) throw new Error("maths mismatch");
console.log("maths ok: L=-1,-2,-1,-3; only L1/L2 touch -> 5 of 6 pairs (sum 15), 2 of 4 triples (sum -9), 0 quads; Delta = 1+7+15+9 = 32 = (1-L3)(1-L4)(1-L1-L2); P = 16, T = 16/32 = 1/2 (node solve agrees)");
const T = { l: [0.25, 1.0, 1.75, 2.5], p: [3.5, 4.25, 5.0, 5.75, 6.5, 7.25], tr: [8.25, 9.0, 9.75, 10.5], q: 11.5, d: 12.5, t: 15.0, reset: 18.5, back: 19.0 };
for (const v of [...T.l, ...T.p, ...T.tr, T.q, T.d, T.t, T.reset, T.back]) if (Math.abs(v * 4 - Math.round(v * 4)) > 1e-9) throw new Error("off grid " + v);
const GEO = { top: { x: 60, y: 270, w: 960, h: 520 }, bot: { x: 60, y: 810, w: 960, h: 520 }, chips: [60, 390, 720].map((x) => ({ x, y: 1350, w: 300, h: 110 })), banner: { x: 130, y: 1540, w: 820, h: 130 } };
const panels = glass("", GEO.top.x, GEO.top.y, GEO.top.w, GEO.top.h, 44) + glass("", GEO.bot.x, GEO.bot.y, GEO.bot.w, GEO.bot.h, 44) +
  GEO.chips.map((c) => glass("", c.x, c.y, c.w, c.h, 30, "chip")).join("") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
const cfg = { T, GEO, L, g, PAIRS, TRIPS, OKP, OKT, NODES };
build({ dir: import.meta.url, title: "Count the non-touching loops v2", DUR, cfg, panels, sched: { T, OKP, OKT } });
