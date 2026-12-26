// v3 (review fixes): SAME INPUT, KERNEL TWICE AS FAST. x(t) = 1 on (0, 2) goes into h1(t) = e^-t and h2(t) = e^-2t.  y = x * h:
//   y(t) = (1 - e^-at) / a            for 0 <= t <= 2,   y(t) = y(2) e^-a(t-2)   for t > 2,   peak y(2) = (1 - e^-2a) / a:  0.865 (a = 1) vs 0.491 (a = 2)
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const y = (a, t) => (t <= 0 ? 0 : t <= 2 ? (1 - Math.exp(-a * t)) / a : ((1 - Math.exp(-2 * a)) / a) * Math.exp(-a * (t - 2)));
// maths: numerical convolution (midpoint rule) == closed form, for both kernels, at many t
for (const a of [1, 2]) for (let t = 0.05; t < 7; t += 0.173) { let I = 0; const n = 20000, dt = t / n; for (let k = 0; k < n; k++) { const tau = (k + 0.5) * dt; const x = tau > 0 && tau < 2 ? 1 : 0; I += x * Math.exp(-a * (t - tau)) * dt; } if (Math.abs(I - y(a, t)) > 2e-4) throw new Error("conv a=" + a + " t=" + t + ": " + I + " vs " + y(a, t)); }
const pk = (a) => (1 - Math.exp(-2 * a)) / a;
if (Math.abs(pk(1) - 0.8647) > 1e-4 || Math.abs(pk(2) - 0.4908) > 1e-4) throw new Error("peak");
const r = pk(2) / pk(1); if (!(r > 0.55 && r < 0.6)) throw new Error("ratio " + r);                    // "about half": 57 %
for (const a of [1, 2]) for (const d of [0.3, 1, 2.5]) if (Math.abs(y(a, 2 + d) / y(a, 2) - Math.exp(-a * d)) > 1e-12) throw new Error("tail");      // tail decays as e^-a d: time constant 1/a
if (Math.abs(y(2, 2 + 0.5) / y(2, 2) - Math.exp(-1)) > 1e-12 || Math.abs(y(1, 3) / y(1, 2) - Math.exp(-1)) > 1e-12) throw new Error("1/e");   // 1/e after 1 s (slow) and after 0.5 s (fast)
if (!(y(1, 2) === pk(1) && y(2, 2) === pk(2))) throw new Error("peak at t = 2");
console.log("maths ok: y = x * h (numeric == closed form), peaks", pk(1).toFixed(3), "/", pk(2).toFixed(3), "ratio", r.toFixed(3), "; tail time constants 1 s / 0.5 s");
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const find = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return x; };
const sg = (s) => { const x = find(s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.3 - 1e-9);
const B = "Flip the kernel, slide it across, and sum the overlap.", C = "The slow kernel remembers, so its output climbs higher.", D = "The fast one forgets. It peaks at just over half, 0.49 versus 0.86, and it fades twice as fast.", E = "Kernel speed sets the memory.";
const T = { k1: sg("Same input.")[0], k2: sg("Kernel twice as fast.")[0], k3: sg("Why is the fast output only point four nine?")[0], k3e: sg("Why is the fast output only point four nine?")[1], pB: sg(B)[0], pBe: sg(B)[1], pC: sg(C)[0], pCe: sg(C)[1], pD: sg(D)[0], pDe: sg(D)[1], pE: sg(E)[0] };
// anchors inside the long units (source time of the unit minus its first speech instant)
T.dPeak = +(T.pD + (3.93 - 0.27)).toFixed(3); T.dFade = +(T.pD + (6.72 - 0.27)).toFixed(3);
T.PK = 1.85;                        // payoff: both outputs finished, peak lines + numbers
T.G0 = +(T.pB - 0.45).toFixed(3);   // the finished outputs hand over to the explanation: kernel and curves reset, ghosts stay
T.F0 = T.pB; T.F1 = +(T.pB + 0.8).toFixed(3); T.S0 = +(T.pB + 1.3).toFixed(3); T.S1 = T.pBe; T.S2 = T.pD; T.S3 = T.dFade + 1.6;
const L = (x) => +(x + LEAD).toFixed(3);
const SUBS = { [B]: [3.54, [["Flip the kernel,", 2.51, 3.54], ["slide it across, and sum the overlap.", 3.76, 5.9]]], [C]: [6.35, [["The slow kernel remembers,", 6.35, 7.91], ["so its output climbs higher.", 8.08, 9.55]]],
  [D]: [0.27, [["The fast one forgets,", 0.27, 1.4], ["It peaks at just over half,", 2.04, 3.7], ["0.49 versus 0.86,", 3.93, 6.22], ["and it fades twice as fast.", 6.72, 8.37]]] };
const CAPS = [];
SEG.forEach(([s, a, b]) => { if (SUBS[s]) { const src0 = SUBS[s][1][0][1]; SUBS[s][1].forEach(([t, x, z], k) => CAPS.push([t, L(a + (x - src0) - (k ? 0.05 : 0.1)), L(a + (z - src0))])); } else CAPS.push([s, +(a + LEAD - 0.1).toFixed(3), +(b + LEAD).toFixed(3)]); });
CAPS[0][1] = 0;
CAPS.forEach((c) => { if (c[0] === "Why is the fast output only point four nine?") c[0] = "Why is the fast output only 0.49?"; });
if (!(T.k3e < T.G0 && T.PK < T.G0 && T.F1 < T.S0 && T.S1 < T.pC && T.pDe + 0.5 < DUR - 0.5)) throw new Error("timing");
const GEO = { L: { x: 32, y: 335, w: 496, h: 845 }, R: { x: 552, y: 335, w: 496, h: 845 }, I: { x: 32, y: 1192, w: 1016, h: 172 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same input, kernel twice as fast (convolution) v3", DUR, cfg: { T, GEO, CAP, CAPS }, panels, sched: { T, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T)); console.log(JSON.stringify(CAPS));
