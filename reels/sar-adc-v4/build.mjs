// BINARY SEARCH vs LINEAR SEARCH on one ADC conversion: Vin = 1.736 V, Vref = 2.56 V, 8 bits, 1 LSB = 10 mV (256 levels).
// Linear (counting) search tests 10 mV, 20 mV, ... until the level exceeds Vin: 174 comparisons, code 173. Binary (SAR) search: 8 comparisons, code 173 = 10101101.
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
// ---- maths first (exact integers: Vin in units of 1 mV, trial voltages in mV)
const VIN_MV = 1736, LSB_MV = 10, VREF_MV = 2560, N = 256;
if (VREF_MV / LSB_MV !== N) throw new Error("Vref / LSB");
const STEPS = []; { let code = 0, lo = 0, hi = N;
  for (let bit = 7; bit >= 0; bit--) { const trial = code + (1 << bit), vt = trial * LSB_MV, keep = VIN_MV >= vt; STEPS.push({ bit, trial, vt, keep, lo, hi }); if (keep) { code = trial; lo = trial; } else hi = trial; }
  if (STEPS.length !== 8 || code !== 173 || STEPS.map((s) => (s.keep ? 1 : 0)).join("") !== "10101101" || hi - lo !== 1 || code !== Math.floor(VIN_MV / LSB_MV)) throw new Error("SAR " + code);
  // the interval halves every step
  STEPS.forEach((s, i) => { if ((s.hi - s.lo) !== N / 2 ** i) throw new Error("interval " + i); });
}
{ let k = 0; while (VIN_MV >= (k + 1) * LSB_MV && k < N - 1) k++;            // linear: passes at 10..1730 mV, fails at 1740 mV
  const comparisons = k + 1; if (k !== 173 || comparisons !== 174) throw new Error("linear " + k); }
for (let v = 0; v < 2560; v += 7) { let c = 0; for (let bit = 7; bit >= 0; bit--) if (v >= (c + (1 << bit)) * LSB_MV) c += 1 << bit; if (c !== Math.floor(v / LSB_MV)) throw new Error("SAR vs floor at " + v); }   // SAR = floor(v / LSB) for every input
if (Math.log2(N) !== 8 || N - 1 !== 255) throw new Error("log2 / worst case");
console.log("maths ok: Vin 1.736 V -> code 173 = 10101101 in 8 comparisons (SAR, trial voltages", STEPS.map((s) => (s.vt / 1000).toFixed(2)).join(" / "), "V); linear search 174 comparisons; log2(256) = 8; worst case N-1 = 255");
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 1.2 - 1e-9);
const T = {
  steps: sg("Two hundred fifty five steps...")[0], eight: sg("or eight?")[0], sv: sg("Same voltage.")[0], lc: sg("Left counts up.")[0], rg: sg("The right side guesses the middle.")[0],
  q1: sg("Above one point two eight volts?")[0], y1: sg("Yes, keep.")[0], q2: sg("Above one point nine two?")[0], n2: sg("No, clear.")[0],
  eg: sg("Each guess halves the range.")[0], e8: sg("Eight guesses, eight bits:")[0], e8e: sg("Eight guesses, eight bits:")[1],
  c173: sg("One seventy three.")[0], v173: sg("One point seven three volts.")[0], lg: sg("Log two of two fifty six is eight.")[0], lge: sg("Log two of two fifty six is eight.")[1],
};
// hook race 0-2.45 s (fast run of both), rewind 2.45-2.85 s, body from T.sv
T.HR0 = 2.45; T.HR1 = 2.85; T.HLOCK = 1.9;
const TTh = STEPS.map((_, i) => +(0.1 + 0.2 * i).toFixed(3)), DTh = TTh.map((x) => +(x + 0.1).toFixed(3));
const dt = (T.e8e - T.eg - 0.3) / 6;
const TTb = STEPS.map((_, i) => (i === 0 ? T.q1 : i === 1 ? T.q2 : +(T.eg + (i - 2) * dt).toFixed(3)));
const DTb = STEPS.map((_, i) => (i === 0 ? T.y1 : i === 1 ? T.n2 : +(TTb[i] + 0.27).toFixed(3)));
if (!(T.HR1 < T.sv && DTb[7] + 0.5 < T.c173 && T.lg > T.v173)) throw new Error("timing");
const CAPS = [];
SEG.forEach(([s, a, b]) => { CAPS.push([s.replace("...", "…").replace("Eight guesses, eight bits:", "Eight guesses, eight bits:"), +(a + LEAD - 0.1).toFixed(3), +(b + LEAD).toFixed(3)]); });
CAPS[0][1] = 0;
// captions show the numbers as numbers
const CAPTXT = { "Two hundred fifty five steps…": "255 steps…", "or eight?": "or 8?", "Above one point two eight volts?": "Above 1.28 volts?", "Above one point nine two?": "Above 1.92?", "Eight guesses, eight bits:": "8 guesses, 8 bits:", "One seventy three.": "173.", "One point seven three volts.": "1.73 volts.", "Log two of two fifty six is eight.": "log₂ 256 = 8." };
CAPS.forEach((c) => { if (CAPTXT[c[0]]) c[0] = CAPTXT[c[0]]; });
const GEO = { L: { x: 32, y: 335, w: 496, h: 845 }, R: { x: 552, y: 335, w: 496, h: 845 }, I: { x: 32, y: 1192, w: 1016, h: 172 } };
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Binary search vs linear search (SAR ADC)", DUR, cfg: { T, GEO, CAP, CAPS, STEPS, TTb, DTb, TTh, DTh, VIN_MV, LSB_MV }, panels, sched: { T, LEAD, TAKE: "voice/take.wav", TTb, DTb } });
console.log("DUR", DUR, JSON.stringify(T));
