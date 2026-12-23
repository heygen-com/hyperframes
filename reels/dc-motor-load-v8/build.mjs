// DC MOTOR, no load vs loaded: same motor, same 12 V. V = E + I*Ra, E = k*w, T = k*I, J dw/dt = T - T_load (friction included in T_load).
// Left: friction only (0.02 N m). Right: 0.80 N m. Steady states are asserted against the closed forms; the transient is integrated (tau = J*Ra/k^2 = 0.25 s).
import fs from "node:fs";
import { buildPage } from "./page3d.mjs";
const V = 12, RA = 0.5, K = 0.1, J = 0.005, TF = 0.02, TLX = 0.78, TLOAD = TLX + TF, HZ = 120, RPM = (w) => (w * 60) / (2 * Math.PI);
const ss = (TL) => { const I = TL / K, w = (V - RA * I) / K; return { I, w, E: K * w }; };
const A = ss(TF), B = ss(TLOAD);
if (Math.abs(A.I - 0.2) > 1e-9 || Math.abs(B.I - 8) > 1e-9 || Math.abs(A.w - 119) > 1e-9 || Math.abs(B.w - 80) > 1e-9) throw new Error("steady states");
if (Math.abs(A.E - 11.9) > 1e-9 || Math.abs(B.E - 8) > 1e-9 || Math.abs((B.I * 10) / 10 - (V - B.E) / RA) > 1e-9) throw new Error("E / I");
if (Math.abs(J * RA / (K * K) - 0.25) > 1e-12) throw new Error("tau");
// ---- timeline (video seconds)
const SEG = JSON.parse(fs.readFileSync(new URL("./voice/segs.json", import.meta.url))).segs;
const LEAD = 0.1;
const sg = (s) => { const x = SEG.find((q) => q[0] === s); if (!x) throw new Error("segment " + s); return [+(x[1] + LEAD).toFixed(3), +(x[2] + LEAD).toFixed(3)]; };
const VEND = SEG[SEG.length - 1][2] + LEAD, DUR = Math.max(24, Math.ceil(VEND + 1.2 - 1e-9));
if (DUR > 25) throw new Error("DUR");
const T = { same: sg("Same twelve volts.")[0], slow: sg("The load slows the rotor.")[0], emf: sg("A slower rotor makes less back EMF.")[0], cur: sg("Current is supply minus back EMF,")[0],
  less: sg("So less back EMF means more current.")[0], tq: sg("Torque is k times current:")[0], dem: sg("the motor draws what the load demands.")[0] };
// load: on at frame 0 (hook shows the contrast), released just before "Same twelve volts", re-applied on "The load slows the rotor", on until the end (frame DUR = frame 0)
T.app0 = 1.5; T.app1 = 2.3; T.appr = 1.0; T.rel0 = +(VEND + 0.05).toFixed(3); T.rel1 = +(T.rel0 + 0.6).toFixed(3);   // both motors start UNLOADED; the brake bites on "Watch the current jump"; released after the last word so frame DUR = frame 0
const sm = (x) => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
// piecewise to avoid any double counting: loaded -> released -> applied
const LOADF = (t) => sm((t - T.app0) / (T.app1 - T.app0)) - sm((t - T.rel0) / (T.rel1 - T.rel0));
const N = Math.round(DUR * HZ), SUB = 20, dt = 1 / (HZ * SUB);
let w = B.w; const W = [], I = [], E = [], TLs = [], AN = [];
let ang = [0, 0];
const wl = [A.w, B.w];   // left: unloaded; right: loaded profile
const wsim = [A.w, B.w];
const S = (side, t) => TF + (TLOAD - TF) * (side === 1 ? LOADF(t) : 0);
const Ws = [[], []], Is = [[], []], Es = [[], []], Ts = [[], []], Ang = [[], []];
for (let side = 0; side < 2; side++) {
  let ww = A.w, a = 0;
  for (let n = 0; n <= N; n++) {
    const t = n / HZ, TL = S(side, t), Iarm = (V - K * ww) / RA;
    Ws[side].push(ww); Is[side].push(Iarm); Es[side].push(K * ww); Ts[side].push(TL); Ang[side].push(a);
    for (let s = 0; s < SUB; s++) { const tt = t + s * dt, TL2 = S(side, tt), I2 = (V - K * ww) / RA; ww += ((K * I2 - TL2) / J) * dt; a += ww * dt; }
  }
}
// asserts: KVL at every sample, frame DUR equals frame 0, speeds / currents at the spoken moments
for (let s = 0; s < 2; s++) for (let n = 0; n <= N; n++) if (Math.abs(V - (Es[s][n] + Is[s][n] * RA)) > 1e-9) throw new Error("KVL");
if (Math.abs(Ws[1][N] - A.w) > 0.05 || Math.abs(Ws[1][0] - A.w) > 1e-9 || Math.abs(Ws[0][N] - A.w) > 1e-3 || Math.abs(Is[1][N] - A.I) > 0.02) throw new Error("loop state");
const at = (arr, t) => arr[Math.round(t * HZ)];
if (Math.abs(at(Ws[1], 1.0) - A.w) > 1e-6 || Math.abs(at(Is[1], 1.0) - 0.2) > 1e-6) throw new Error("unloaded at the start");
if (Math.abs(at(Ws[1], T.emf) - B.w) > 0.5 || at(Is[1], T.emf) < 7.9) throw new Error("loaded state at 'less back EMF'");
if (!(at(Is[1], 2.5) > 6 && at(Is[1], 1.5) < 0.25 && at(Is[1], 2.0) > 2)) throw new Error("current jump visible by 2.5 s");
console.log("current at 1.2 / 1.8 / 2.5 s:", at(Is[1], 1.5).toFixed(2), at(Is[1], 2.0).toFixed(2), at(Is[1], 2.35).toFixed(2));
if (Math.abs(RPM(A.w) - 1136.4) > 0.1 || Math.abs(RPM(B.w) - 763.9) > 0.1) throw new Error("rpm");
// visual spin: 1.5 rev/s for the unloaded motor (schematic, ratio kept), 12 wedges in 2 colours -> 60 deg symmetry; make the angle at DUR equal the angle at 0 mod 60 deg by a tiny linear correction
const SC = (2.2 * 2 * Math.PI) / A.w, PER = Math.PI / 3, VA = [[], []];
for (let s = 0; s < 2; s++) { const tot = Ang[s][N] * SC; const rem = ((tot % PER) + PER) % PER; const corr = rem > PER / 2 ? PER - rem : -rem; for (let n = 0; n <= N; n++) VA[s].push(Ang[s][n] * SC + (corr * n) / N); }
for (let s = 0; s < 2; s++) { let mx = 0, mn = 9; for (let n = 1; n <= N; n++) { const d = VA[s][n] - VA[s][n - 1]; mx = Math.max(mx, d); mn = Math.min(mn, d); } if (mn <= 0 || mx / PER > 0.2) throw new Error("spin must be forward and < 0.2 period per frame-at-120Hz"); }
console.log("spin ratio loaded/unloaded", (Ang[1][Math.round(10 * HZ)] - Ang[1][Math.round(9 * HZ)]) / (Ang[0][Math.round(10 * HZ)] - Ang[0][Math.round(9 * HZ)]), "= rpm ratio", (B.w / A.w).toFixed(4));
for (let s = 0; s < 2; s++) { const d = (VA[s][N] - VA[s][0]) / PER; if (Math.abs(d - Math.round(d)) > 1e-9) throw new Error("angle loop"); }
const r1 = (a) => a.map((x) => +x.toFixed(4));
// electron-flow phase along the wire: 0.15 wire-lengths per (A*s), 14 dots => period 1/14, corrected linearly so frame DUR = frame 0
const CPH = [[], []], DOTS = 14;
for (let s = 0; s < 2; s++) { let p = 0; const arr = [0]; for (let n = 1; n <= N; n++) { p += 0.5 * (Is[s][n] + Is[s][n - 1]) / HZ; arr.push(p * 0.15); } const per = 1 / DOTS, rem = ((arr[N] % per) + per) % per, corr = rem > per / 2 ? per - rem : -rem; for (let n = 0; n <= N; n++) CPH[s].push(arr[n] + (corr * n) / N); const d = (CPH[s][N] - CPH[s][0]) / per; if (Math.abs(d - Math.round(d)) > 1e-9) throw new Error("flow loop"); }
const SIM = { CP: CPH.map((a) => a.map((x) => +x.toFixed(5))), W: Ws.map(r1), I: Is.map(r1), E: Es.map(r1), VA: VA.map((a) => a.map((x) => +x.toFixed(5))), TL: Ts.map(r1) };
console.log("maths ok: no load", RPM(A.w).toFixed(1), "rpm", A.I, "A E", A.E, "| loaded", RPM(B.w).toFixed(1), "rpm", B.I, "A E", B.E, "| current x", B.I / A.I, "| tau 0.25 s");
const CAPS = []; SEG.forEach(([s, a, b]) => CAPS.push([s.replace("EMF", "back-EMF").replace("back back-EMF", "back-EMF").replace("twelve", "12"), +(a + LEAD - 0.1).toFixed(3), +(b + LEAD).toFixed(3)])); CAPS[0][1] = 0; for (let q = 0; q < CAPS.length; q++) CAPS[q][2] = +Math.min(CAPS[q][2] + 0.2, q + 1 < CAPS.length ? CAPS[q + 1][1] : 1e9).toFixed(3);
const wc = CAPS.find((c) => c[0] === "Watch the current jump."); wc[1] = 1.8; wc[2] = 2.45;   // reviewer-measured VO: "Watch the current jump." 1.8-2.35 s
const GEO = {};
const CAP = { x: 90, y: 1384, w: 900, h: 72 };
const nums = { TLX, TF, A: { rpm: RPM(A.w), I: A.I, E: A.E }, B: { rpm: RPM(B.w), I: B.I, E: B.E }, V, RA, K, TLOAD };
buildPage({ dir: import.meta.url, title: "DC motor: same motor, add a load (3D)", DUR, cfg: { T, GEO, CAP, CAPS, SIM, HZ, nums, DOTS }, sched: { T, LEAD, TAKE: "voice/take.wav", HZ, W: SIM.W, TL: SIM.TL } });
console.log("DUR", DUR);
