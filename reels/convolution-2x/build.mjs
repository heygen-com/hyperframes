// SAME INPUT, KERNEL TWICE AS FAST. x(t) = 1 on (0, 2) goes into h1(t) = e^-t and h2(t) = e^-2t.  y = x * h:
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
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.2 - 1e-9);
const T = { k1: sg("Same input.")[0], k2: sg("Make the kernel twice as fast.")[0], p1: sg("One pulse goes into both systems.")[0], p2: sg("Flip the kernel, slide it across, and sum the overlap.")[0],
  p3: sg("The slow kernel remembers, so its output climbs higher.")[0], p4: sg("The fast one forgets. It keeps about half the peak, and it fades twice as fast.")[0], p5: sg("Kernel speed sets the memory.")[0] };
T.p3e = sg("The slow kernel remembers, so its output climbs higher.")[1]; T.p4e = sg("The fast one forgets. It keeps about half the peak, and it fades twice as fast.")[1]; T.p2e = sg("Flip the kernel, slide it across, and sum the overlap.")[1];
T.R0 = 2.55; T.R1 = 2.95; T.F0 = 4.95; T.F1 = 5.7;             // hook rewind; the kernel flips
T.S0 = T.p2; T.S1 = T.p2e; T.S2 = T.p3 + 3.0; T.S3 = T.p4e - 0.15;   // slide to the end of the pulse, then slowly on, then through the tail
const L = (x) => +(x + LEAD).toFixed(3);
const CAPS = [];
const SPLIT = { "Flip the kernel, slide it across, and sum the overlap.": [["Flip the kernel,", 5.66, 6.69], ["slide it across, and sum the overlap.", 6.91, 9.05]],
  "The slow kernel remembers, so its output climbs higher.": [["The slow kernel remembers,", 10.0, 11.56], ["so its output climbs higher.", 11.73, 13.2]],
  "The fast one forgets. It keeps about half the peak, and it fades twice as fast.": [["The fast one forgets.", 14.15, 15.33], ["It keeps about half the peak,", 15.82, 16.99], ["and it fades twice as fast.", 17.07, 19.15]] };
SEG.forEach(([s, a, b]) => { if (SPLIT[s]) SPLIT[s].forEach(([t, x, z]) => CAPS.push([t, L(x - 0.05), L(z)])); else CAPS.push([s, +(a + LEAD - 0.1).toFixed(3), +(b + LEAD).toFixed(3)]); });
CAPS[0][1] = 0;
if (!(T.R1 < T.p1 && T.F1 < T.p2 && T.S1 < T.p3 && T.S2 < T.p4)) throw new Error("timing");
const GEO = { L: { x: 32, y: 335, w: 496, h: 845 }, R: { x: 552, y: 335, w: 496, h: 845 }, I: { x: 32, y: 1192, w: 1016, h: 172 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same input, kernel twice as fast (convolution)", DUR, cfg: { T, GEO, CAP, CAPS }, panels, sched: { T, LEAD, TAKE: "voice/take.wav" } });
console.log("DUR", DUR, JSON.stringify(T));
