// SPOT THE MISTAKE (18 s loop, light Liquid Glass): G1 = 2 in series with an inner loop (G2 = 3, H1 = 1), then outer unity negative feedback.
//   node build.mjs  ->  index.html + dist/ ; the maths is checked in exact rational arithmetic.
import { build, glass, C } from "../_liquid/page.mjs";
const DUR = 20.0;
// ---- exact rationals (BigInt)
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
const Q = (n, d = 1n) => { n = BigInt(n); d = BigInt(d); if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d) || 1n; return [n / g, d / g]; };
const add = (a, b) => Q(a[0] * b[1] + b[0] * a[1], a[1] * b[1]), mul = (a, b) => Q(a[0] * b[0], a[1] * b[1]), div = (a, b) => Q(a[0] * b[1], a[1] * b[0]);
const eq = (a, b, w) => { if (a[0] !== b[0] || a[1] !== b[1]) throw new Error(`${w}: ${a} vs ${b}`); };
const one = Q(1), G1 = Q(2), G2 = Q(3), H1 = Q(1), H2 = Q(1);
// correct chain: inner loop (negative feedback) G2/(1 + G2 H1), series with G1, outer unity negative feedback T/(1 + T)
const inner = div(G2, add(one, mul(G2, H1))); eq(inner, Q(3, 4), "step 1 = 3/4");
const T = mul(G1, inner); eq(T, Q(3, 2), "step 2 = 3/2");
const CR = div(T, add(one, T)); eq(CR, Q(3, 5), "step 3 = C/R = 3/5");
// one-shot check with the whole diagram written as one equation: C = G2 e2, e2 = G1 e1 - H1 C, e1 = R - C  ->  C/R = G1G2 / (1 + G2H1 + G1G2)
eq(div(mul(G1, G2), add(add(one, mul(G2, H1)), mul(G1, G2))), CR, "whole-diagram formula");
// the wrong chain of the puzzle: the sign of the feedback is flipped in step 1, and every later step is right given its input
const wInner = div(G2, add(one, Q(-1n * (G2[0] * H1[0]), G2[1] * H1[1]))); eq(wInner, Q(-3, 2), "wrong step 1 = 3/(1-3) = -3/2");
const wT = mul(G1, wInner); eq(wT, Q(-3), "wrong step 2 = -3");
const wCR = div(wT, add(one, wT)); eq(wCR, Q(3, 2), "wrong step 3 = (-3)/(1-3) = 3/2");
// the wrong answer differs from the right one, and sign-flipped feedback is the only change
if (wCR[0] === CR[0] && wCR[1] === CR[1]) throw new Error("the wrong chain must end elsewhere");
console.log("maths ok (exact): inner 3/(1+3) = 3/4; 2 x 3/4 = 3/2; (3/2)/(1+3/2) = 3/5 = C/R; whole-diagram C/R = G1G2/(1+G2H1+G1G2) = 6/10 = 3/5; the wrong chain 3/(1-3) = -3/2 -> -3 -> 3/2");

const TS = { row2: 1.0, row3: 2.0, think: 4.0, cd: [5.0, 6.0, 7.0], warn: 8.0, fix1: 11.5, fix2: 13.0, fix3: 14.5, result: 16.0, reset: 18.75, swapBack: 19.0 };
for (const [k, v] of Object.entries(TS)) if (![v].flat().every((x) => Math.abs(x * 4 - Math.round(x * 4)) > 1e-9 === false)) throw new Error("off the 0.25 s grid: " + k);
const GEO = { diagram: { x: 60, y: 280, w: 960, h: 580 }, rows: [0, 1, 2].map((i) => ({ x: 60, y: 890 + i * 200, w: 960, h: 180 })), banner: { x: 130, y: 1540, w: 820, h: 130 } };
const panels = glass("", GEO.diagram.x, GEO.diagram.y, GEO.diagram.w, GEO.diagram.h, 44) +
  GEO.rows.map((r) => glass("", r.x, r.y, r.w, r.h, 36, "chip")).join("") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
build({ dir: import.meta.url, title: "Spot the mistake", DUR, cfg: { T: TS, GEO }, panels, sched: { T: TS } });
