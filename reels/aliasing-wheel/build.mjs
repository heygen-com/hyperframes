// ALIASING WHEEL (29 s voice-over, loop-safe, light Liquid Glass): one wheel at 9 rev/s, one marked spoke, filmed by two cameras.
// Camera A: 30 pictures/s (108 deg per picture, spins forward). Camera B: 10 pictures/s (324 deg = -36 deg per picture, spins backwards
// at 1 rev/s); its knob slides 10 -> 9 pictures/s and the wheel freezes, then back to 10 under the end card.
// True sample-and-hold: each camera takes a picture at its own exact sample times t_k and the screen shows the latest one; the marked
// spoke's angle in a picture is 360 * 9 * t_k. Camera B's sample times come from its frame-rate curve: phi(t) = integral of f_s, t_k = phi^-1(k).
import fs from "node:fs";
import { build, glass } from "../_liquid/page.mjs";
const F = 9;                                                   // wheel, rev/s
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0].startsWith(s)); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD;
const DUR = Math.ceil(VEND + 0.6 - 1e-9);
// ---- camera B frame rate: 10, eased ramp to 9 (R1 .. R1 + D1), hold 9, eased ramp back to 10 ending exactly at DUR.
// phi(DUR) = R1 + D1/2 - H/2 + 9.5 DUR must be an integer, so that B takes a picture exactly at t = DUR (angle 360 * 9 * DUR = 0 mod 360)
const D1 = 1.6, H = DUR - 1.5;
const frac = (x) => x - Math.floor(x);
let R1 = sg("At nine pictures")[0] + 0.4;                      // the slide starts under "At nine pictures a second"
R1 = R1 - frac(R1 + D1 / 2 - H / 2 + 9.5 * DUR) ;            // nudge earlier (< 1 s) so phi(DUR) is an integer
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
const fsB = (t) => (t < R1 ? 10 : t < R1 + D1 ? 10 - ez((t - R1) / D1) : t < H ? 9 : 9 + ez((t - H) / (DUR - H)));
const phiB = (t) => {                                           // exact integral (the eased ramps integrate to half their length)
  const ramp = (u, d) => (u - (d / Math.PI) * Math.sin((Math.PI * u) / d)) / 2;   // integral of ez over [0, u] for a ramp of length d
  if (t <= R1) return 10 * t;
  if (t <= R1 + D1) return 10 * R1 + 10 * (t - R1) - ramp(t - R1, D1);
  const p1 = 10 * R1 + 10 * D1 - D1 / 2;
  if (t <= H) return p1 + 9 * (t - R1 - D1);
  return p1 + 9 * (H - R1 - D1) + 9 * (t - H) + ramp(t - H, DUR - H);
};
const PHI_END = phiB(DUR);
if (Math.abs(PHI_END - Math.round(PHI_END)) > 1e-9) throw new Error("phi(DUR) not an integer: " + PHI_END);
const TB = [];                                                  // camera B sample times
for (let k = 0; k <= Math.round(PHI_END); k++) { let a = 0, b = DUR; for (let it = 0; it < 80; it++) { const m = (a + b) / 2; if (phiB(m) < k) a = m; else b = m; } TB.push((a + b) / 2); }
// ---- asserts: the claims the voice makes
const ang = (t) => ((360 * F * t) % 360 + 360) % 360;
const wrap = (d) => ((d + 540) % 360) - 180;                   // the step the eye picks (shortest way), -180..180
if (Math.abs(360 * F / 30 - 108) > 1e-12 || Math.abs(wrap(108) - 108) > 1e-12) throw new Error("A: 108 deg per picture, forward");
if (Math.abs(360 * F / 10 - 324) > 1e-12 || Math.abs(wrap(324) + 36) > 1e-12) throw new Error("B: 324 deg per picture = 36 deg back");
if (Math.abs((wrap(324) / 360) * 10 + 1) > 1e-12) throw new Error("B: backwards at 1 rev/s");
if (Math.abs(Math.abs(F - 10) - 1) > 0 || !(10 < 2 * F) || !(30 > 2 * F)) throw new Error("Nyquist: A > 2f, B < 2f, alias |9 - 10| = 1 Hz");
for (let k = 1; k < TB.length; k++) { const t = TB[k]; if (t > R1 + D1 + 1e-6 && t < H - 1e-6 && TB[k - 1] > R1 + D1 + 1e-6) { const d = wrap(ang(t) - ang(TB[k - 1])); if (Math.abs(d) > 1e-6) throw new Error("9 pictures/s must freeze the wheel, step " + d); } }
if (Math.abs(TB[TB.length - 1] - DUR) > 1e-7 || ang(DUR) > 1e-6 || Math.abs(ang(DUR) - ang(0)) > 1e-6) throw new Error("loop: B takes a picture at DUR with the spoke where it started");
if (Math.abs((30 * DUR) - Math.round(30 * DUR)) > 1e-9) throw new Error("loop: A's pictures close the loop");
console.log("physics ok: A 108 deg/picture forward; B 324 = -36 deg/picture, 1 rev/s back; freeze at 9; B pictures", TB.length, "phi(DUR)", PHI_END.toFixed(6));
// ---- story times
const T = {
  q: sg("So why")[0], wheel: sg("The wheel turns")[0], camB: sg("Camera B")[0], between: sg("Between pictures")[0], almost: sg("Almost")[0], eye: sg("Your eye")[0],
  alias: sg("That's")[0], slower: sg("Sample slower")[0], fast: sg("and fast")[0], back: sg("or even")[0], nine: sg("At nine")[0], freezes: sg("it freezes")[0],
  rule: sg("Rule:")[0], R1, D1, H,
};
const SEC = [[0, "hook"], [T.wheel - 0.15, "stats"], [T.between - 0.15, "arc"], [T.alias - 0.15, "freq"], [T.nine - 0.15, "knob"], [T.rule - 0.15, "card"], [DUR - 0.75, "hook"]];
// captions: one per spoken segment ("That's" + "aliasing." joined), 0.1 s before the words; the first from frame 0
const CAPS = [];
SEG.forEach(([s, a, b]) => { const A = +(a + LEAD - 0.1).toFixed(3), B = +(b + LEAD).toFixed(3); if (s === "aliasing.") { CAPS[CAPS.length - 1][0] = "That's aliasing."; CAPS[CAPS.length - 1][2] = B; return; } CAPS.push([s.replace("324 degrees", "three hundred twenty-four degrees").replace("36 degrees", "thirty-six degrees").replace("sample faster", "Sample faster"), A, B]); });
CAPS[0][1] = 0;
const GEO = { a: { x: 60, y: 330, w: 470, h: 540 }, b: { x: 550, y: 330, w: 470, h: 540 }, p: { x: 60, y: 885, w: 960, h: 410 } };
const CAP = { x: 90, y: 1310, w: 900, h: 88 };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Aliasing wheel", DUR, cfg: { T, SEC, GEO, CAP, CAPS, TB, F }, panels, sched: { T, SEC, LEAD, TAKE: "voice/take.wav", TBn: TB.length } });
console.log("DUR", DUR, "R1", R1.toFixed(3), "H", H, "sections", SEC.map((s) => s[0].toFixed(2) + " " + s[1]).join(" | "));
