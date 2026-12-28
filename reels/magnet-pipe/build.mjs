// MAGNET IN A PIPE: the same neodymium magnet falls through a plastic tube and through a copper tube.
// Physics (all asserted below, nothing drawn by feel):
//  * eddy-current drag on a moving magnet is linear in speed, F = k v, with k = sigma * Integral(B_r^2 dV) over the conducting wall (low magnetic Reynolds number: the
//    induced currents do not change the magnet's field); the magnet is a uniformly magnetised cylinder = a solenoid current sheet K = M, so A_phi comes from complete
//    elliptic integrals (loop formula, Jackson 5.37) and B_r = -dA_phi/dz is the difference of the two end loops. Wall of finite thickness is integrated in r.
//  * cross-checks: (1) a tiny magnet with the same moment reproduces the thin-wall dipole closed form k = (45/1024) mu0^2 p^2 sigma d / a^4 to < 1e-3;
//    (2) the closed form is itself re-derived by numerical integration of the dipole field;
//  * terminal speed v_t = m g / k, tau = m / k, fall time from v = v_t (1 - exp(-t/tau)); plastic = free fall.
//  * Lenz: the current direction in a ring is sign(E_phi) = sign(-u B_r) (u = magnet velocity); above the magnet B_r > 0, below B_r < 0, so the rings circulate in opposite directions,
//    and the axial force on the magnet = -sigma u Integral(B_r^2) opposes u.
import fs from "node:fs";
import { buildPage } from "./page3d.mjs";
const mu0 = 4e-7 * Math.PI, g = 9.81;
const BR = 1.30, RM = 5e-3, LM = 10e-3, RHO = 7500;                    // N42 cylinder 10 x 10 mm
const SIG = 5.96e7, RI = 7.5e-3, RO = 8.5e-3, RA = 0.5 * (RI + RO), WALL = RO - RI, LT = 0.5;   // copper tube: mean radius 8 mm, wall 1 mm, 0.5 m long
const M0 = BR / mu0, VOL = Math.PI * RM * RM * LM, P = M0 * VOL, MASS = RHO * VOL;
// ---- complete elliptic integrals (AGM), parameter m = k^2
function KE(m) { let a = 1, b = Math.sqrt(1 - m), c = Math.sqrt(m), s = 0.5 * m, pw = 0.5; for (let i = 0; i < 40 && Math.abs(c) > 1e-17; i++) { const an = (a + b) / 2, bn = Math.sqrt(a * b); c = (a - b) / 2; a = an; b = bn; pw *= 2; s += pw * c * c; } const K = Math.PI / (2 * a); return [K, K * (1 - s)]; }
if (Math.abs(KE(0.5)[0] - 1.8540746773013719) > 1e-12 || Math.abs(KE(0.5)[1] - 1.3506438810476755) > 1e-12) throw new Error("elliptic integrals");
const Aloop = (r, z, Rl) => { const m = (4 * Rl * r) / ((Rl + r) ** 2 + z * z), [K, E] = KE(m); return (mu0 / (2 * Math.PI)) * Math.sqrt(Rl / r) * ((2 - m) * K - 2 * E) / Math.sqrt(m); };   // A_phi of a unit-current loop of radius Rl
const Br = (r, zeta, Rl, L, Mag) => -Mag * (Aloop(r, zeta + L / 2, Rl) - Aloop(r, zeta - L / 2, Rl));   // B_r of a magnetised cylinder (radius Rl, length L)
// Gauss-Legendre 8 (r) and composite Simpson (zeta)
const GL = [[-0.9602898564975363, 0.1012285362903763], [-0.7966664774136267, 0.2223810344533745], [-0.525532409916329, 0.3137066458778873], [-0.1834346424956498, 0.362683783378362]];
const gl = (f, a, b) => { let s = 0; for (const [x, w] of GL) for (const sg of [-1, 1]) s += w * f(0.5 * (a + b) + 0.5 * (b - a) * sg * Math.abs(x)); return 0.5 * (b - a) * s; };
const simpson = (f, a, b, n) => { const h = (b - a) / n; let s = f(a) + f(b); for (let i = 1; i < n; i++) s += f(a + i * h) * (i % 2 ? 4 : 2); return (s * h) / 3; };
const ZR = 0.12, NZ = 4000;
const kFinite = (Rl, L, Mag, r0, r1) => SIG * 2 * Math.PI * gl((r) => r * simpson((z) => Br(r, z, Rl, L, Mag) ** 2, -ZR, ZR, NZ), r0, r1);
const kThin = (Rl, L, Mag, a, d) => SIG * 2 * Math.PI * a * d * simpson((z) => Br(a, z, Rl, L, Mag) ** 2, -ZR, ZR, NZ);
const kDipole = (p, d, a) => (45 / 1024) * mu0 ** 2 * p ** 2 * SIG * d / a ** 4;
const K_CLOSED = kDipole(P, WALL, RA);
// (2) the closed form from numerical integration of the point-dipole field B_r = 3 mu0 p r z / (4 pi (r^2+z^2)^2.5)
const Brd = (r, z) => (3 * mu0 * P * r * z) / (4 * Math.PI * (r * r + z * z) ** 2.5);
const K_DIPNUM = SIG * 2 * Math.PI * RA * WALL * simpson((z) => Brd(RA, z) ** 2, -0.6, 0.6, 20000);
if (Math.abs(K_DIPNUM / K_CLOSED - 1) > 1e-3) throw new Error("dipole closed form vs numerical integration " + K_DIPNUM / K_CLOSED);
// (1) tiny magnet, same moment: loop formula must reproduce the closed form
const sc = 0.03, Rs = RM * sc, Ls = LM * sc, Ms = P / (Math.PI * Rs * Rs * Ls);
const K_SMALL = kThin(Rs, Ls, Ms, RA, WALL);
if (Math.abs(K_SMALL / K_CLOSED - 1) > 1e-3) throw new Error("tiny-magnet loop formula vs dipole closed form " + K_SMALL / K_CLOSED);
// the finite magnet and the finite wall: this is the k the reel uses
const K = kFinite(RM, LM, M0, RI, RO), K_THINFIN = kThin(RM, LM, M0, RA, WALL);
const VT = (MASS * g) / K, TAU = MASS / K, RMAG = mu0 * SIG * VT * RA;
console.log(`p ${P.toFixed(4)} A m2, m ${(MASS * 1e3).toFixed(3)} g | k: dipole closed form ${K_CLOSED.toFixed(4)}, finite magnet + thin wall ${K_THINFIN.toFixed(4)}, finite magnet + finite wall ${K.toFixed(4)} N s/m`);
console.log(`v_t ${VT.toFixed(4)} m/s, tau ${(TAU * 1e3).toFixed(2)} ms, magnetic Reynolds number ${RMAG.toFixed(3)}`);
if (!(RMAG < 0.2)) throw new Error("magnetic Reynolds number: quasi-static model invalid");
if (!(K > 0.3 * K_CLOSED && K < 1.2 * K_CLOSED)) throw new Error("finite k implausible");
// ---- Lenz: B_r sign and where the currents are strongest
let ZS = 0, best = 0; for (let z = 0.0005; z < 0.03; z += 0.0005) { const b = Math.abs(Br(RA, z, RM, LM, M0)); if (b > best) { best = b; ZS = z; } }
const brUp = Br(RA, ZS, RM, LM, M0), brDn = Br(RA, -ZS, RM, LM, M0);
const U = -1;                                                           // the magnet falls: u = -v (z up), moment along +z (north up)
const EUP = -U * brUp, EDN = -U * brDn;                                 // E_phi = -u B_r  (> 0 = counter-clockwise seen from above)
if (!(brUp > 0 && brDn < 0 && Math.abs(brUp + brDn) < 1e-9 * Math.abs(brUp))) throw new Error("B_r symmetry / sign");
if (!(EUP > 0 && EDN < 0)) throw new Error("Lenz: ring directions");
// axial force on the magnet from the induced currents, F = -sigma u Integral B_r^2 dV ... computed from the same integral, must oppose the motion (the rings above attract, the rings below repel)
const FZ_PER_V = -K;                                                    // F_z = -k u  with u = V_z
if (!(FZ_PER_V * U > 0)) throw new Error("drag must oppose the motion");
console.log(`strongest ring offset zeta* = +-${(ZS * 1e3).toFixed(2)} mm; B_r above ${brUp.toExponential(2)} T, below ${brDn.toExponential(2)} T -> ring above counter-clockwise, ring below clockwise (seen from above), net force upward`);
// ---- motion (scene units: 1 unit = 10 mm, y up, tube rim y = 0, base top y = -50)
const U10 = 100, Y_HOLD = 1.4, Y_BASE = -LT * U10, Y_REST = Y_BASE + (LM * U10) / 2, DROP = (Y_HOLD - Y_REST) / U10;
const T_FREE = Math.sqrt((2 * DROP) / g);
const xC = (s) => VT * (s - TAU * (1 - Math.exp(-s / TAU)));
let lo = 0, hi = 60; for (let i = 0; i < 200; i++) { const mid = (lo + hi) / 2; if (xC(mid) < DROP) lo = mid; else hi = mid; } const T_COPPER = (lo + hi) / 2;
console.log(`drop ${(DROP * 100).toFixed(1)} cm: plastic ${T_FREE.toFixed(3)} s, copper ${T_COPPER.toFixed(3)} s (ratio ${(T_COPPER / T_FREE).toFixed(1)})`);
if (!(T_COPPER > 3 && T_COPPER < 8)) throw new Error("copper time");
if (Math.abs(VT - K ** -1 * MASS * g) > 1e-12) throw new Error("v_t");
if (Math.abs(K * VT - MASS * g) > 1e-12) throw new Error("force balance k v_t = m g");
// ---- timeline (video seconds). Release at t = 0 (motion from frame 0); the copper fall plays in real time, then a second run ("x-ray replay") shows the currents.
const DUR = 12.0, T = { rel: 0 };
T.land = T.rel + T_FREE; T.cland = T.rel + T_COPPER;
T.rep0 = 6.5; T.rland = T.rep0 + T_COPPER;                                   // replay: the copper magnet is set back to the release height at rep0 (hidden by a white flash) and falls again in real time
T.cland2 = T.cland + 0.06;
Object.assign(T, { rings0: 6.65, rings1: 7.2, arr0: 8.3, arr1: 8.8, ans: 9.95, rule1: DUR + 5, ret1: DUR + 6 });
if (!(T.cland < T.rep0 - 1.0 && T.rland < DUR - 0.5 && T.arr1 < T.ans)) throw new Error("timeline");
// restitution of the plastic magnet on the base: tiny (0.06), so the magnet visibly stays down after the first touch (max rebound 0.2 mm... checked below)
const E_REST = 0.06, vimp = g * T_FREE;
const sampleHz = 240, N = Math.round(DUR * sampleHz);
const yP = [], yC = [], vC = [];
const bounces = []; { let v = vimp, t0 = T.land; for (let n = 0; n < 3; n++) { v *= E_REST; const fl = (2 * v) / g; bounces.push([t0, fl, v]); t0 += fl; } }
const runC = (s) => ({ y: Y_HOLD - U10 * xC(s), v: VT * (1 - Math.exp(-s / TAU)) });
for (let n = 0; n <= N; n++) {
  const t = n / sampleHz, s = t - T.rel;
  let y;
  if (t < T.land) y = Y_HOLD - U10 * 0.5 * g * s * s;
  else { y = Y_REST; for (const [t0, fl, v] of bounces) if (t >= t0 && t < t0 + fl) { const u = t - t0; y = Y_REST + U10 * (v * u - 0.5 * g * u * u); } }
  yP.push(y);
  let yc, vc;
  if (t < T.cland) { const r = runC(s); yc = r.y; vc = r.v; }
  else if (t < T.rep0) { yc = Y_REST; vc = 0; }
  else if (t < T.rland) { const r = runC(t - T.rep0); yc = r.y; vc = r.v; }
  else { yc = Y_REST; vc = 0; }
  yC.push(yc); vC.push(vc);
}
const at = (a, t) => a[Math.round(t * sampleHz)];
// asserts on the sampled motion
const lerpAt = (a, t) => { const x = t * sampleHz, i = Math.min(a.length - 2, Math.floor(x)), f = x - i; return a[i] * (1 - f) + a[i + 1] * f; };   // what the page renders at time t
const tf = Math.ceil(T.land * 60 - 1e-9) / 60;                                                   // first video frame at or after the landing: the timer freezes on this frame
if (Math.abs(lerpAt(yP, tf) - Y_REST) > 0.25) throw new Error("plastic magnet must be on the base on the first frame at/after T.land: " + lerpAt(yP, tf));
if (lerpAt(yP, tf - 1 / 60) - Y_REST < 0.3) throw new Error("plastic magnet should still be in the air on the frame before");
console.log("timer freeze frame", (tf * 60).toFixed(0), "t =", tf.toFixed(4), "; frame before: magnet", (lerpAt(yP, tf - 1 / 60) - Y_REST).toFixed(2), "units above the rest height");
let maxReb = 0; for (let n = 0; n <= N; n++) if (n / sampleHz >= T.land) maxReb = Math.max(maxReb, yP[n] - Y_REST);
if (maxReb > 0.2) throw new Error("rebound too large " + maxReb); console.log("plastic rebound max", (maxReb * 10).toFixed(2), "mm");
for (let n = 0; n <= N; n++) { const t = n / sampleHz; for (const t0 of [T.rel, T.rep0]) if (t > t0 + 5 * TAU && t < t0 + T_COPPER - 0.02 && Math.abs(K * vC[n] - MASS * g) / (MASS * g) > 0.01) throw new Error("force balance at " + t); }
for (const t0 of [T.rel, T.rep0]) { const vsamp = (at(yC, t0 + 2.0) - at(yC, t0 + 1.0)) / U10; if (Math.abs(-vsamp / VT - 1) > 0.005) throw new Error("copper speed from positions " + vsamp); }
if (Math.abs(yP[0] - Y_HOLD) > 1e-9 || Math.abs(yC[0] - Y_HOLD) > 1e-9 || Math.abs(at(yC, T.rep0) - Y_HOLD) > 1e-9) throw new Error("held at the top at t=0 and at the replay start");
if (at(yC, T.cland) > Y_REST + 0.02 || Math.abs(at(yC, T.rland) - Y_REST) > 0.02) throw new Error("copper landings");
const r3 = (a) => a.map((x) => +x.toFixed(3));
const RING_Z = [ZS, 0.016, 0.028]; const RINGS = RING_Z.map((z) => ({ z: +(z * U10).toFixed(3), w: +(Math.abs(Br(RA, z, RM, LM, M0)) / best).toFixed(3) }));
if (!(RINGS[0].w > RINGS[1].w && RINGS[1].w > RINGS[2].w)) throw new Error("ring profile must decay with distance");
console.log("rings (offset in units of 10 mm, relative |B_r|):", JSON.stringify(RINGS));
const DIR = { up: EUP > 0 ? 1 : -1, dn: EDN > 0 ? 1 : -1 };   // +1 = counter-clockwise seen from above (from the asserted E_phi signs)
if (DIR.up !== 1 || DIR.dn !== -1) throw new Error("ring sense");
const MOTION = { hz: sampleHz, yP: r3(yP), yC: r3(yC), vC: vC.map((x) => +(x / VT).toFixed(4)) };
const NUM = { k: +K.toFixed(4), vt: +VT.toFixed(4), tFree: +T_FREE.toFixed(3), tCopper: +T_COPPER.toFixed(2), zs: +(ZS * 100).toFixed(3), mass: +(MASS * 1e3).toFixed(2) };
console.log("numbers on screen:", JSON.stringify(NUM), "| copper falls", ((T_COPPER / T_FREE)).toFixed(1), "x slower");
fs.writeFileSync(new URL("./scripts/key_frac.txt", import.meta.url), "0.5\n");
buildPage({ dir: import.meta.url, title: "Magnet in a pipe", DUR, cfg: { T, MOTION, NUM, RINGS, DIR, RATIO: Math.round(T_COPPER / T_FREE), GEO: { YH: Y_HOLD, YB: Y_BASE, YR: Y_REST, RI: RI * U10, RO: RO * U10, RM: RM * U10, LM: LM * U10, LT: LT * U10 } }, sched: { T } });
