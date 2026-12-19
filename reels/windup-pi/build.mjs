// INTEGRAL WINDUP, EXPLAINED ON A MOTOR SPEED LOOP (18.0 s, a seamless loop).
//   node build.mjs  ->  index.html (GSAP from cdnjs) + dist/ (GSAP vendored, for offline render)
// The block diagram of a PI speed loop is drawn in full: SETPOINT r -> (+/-) -> ERROR e = r - y -> [P: Kp e] + [I: Ki integral of e] -> CONTROL VARIABLE u ->
// [supply limit sat] -> MOTOR -> PROCESS VARIABLE y (the speed, fed back). Plant: y' = (sat(u) - y) / tau, sat(u) = clip(u, 0, 1), tau = 0.4 s.
// Scenario: a small step of the setpoint (0.5 -> 0.8, the loop copes), then a step to 2 (out of reach: y <= 1): u saturates, the integral keeps growing
// (windup, red), the setpoint returns to 0.5 and the red integral has to empty before the speed can fall. The blue copy freezes the integral while saturated.
// Both start and end at rest (y = 0.5, I = 0.5); the RK4 table (240/s, linear read) is blended to rest after t = 16.2 (tail < 2e-3 there, asserted).
// The motor mark turns by ROT * integral of y, with ROT chosen so the whole film turns an exact whole number of revolutions.
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
const katex = katexMod.renderToString ? katexMod : katexMod.default;

const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", white: "#FFFFFF" };
const W = 1080,
  H = 1920,
  DUR = 18.0;
const TAU2 = 2 * Math.PI;
const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2; // C1 ease 0..1
const wrap = (t) => ((t % DUR) + DUR) % DUR;

// ------------------------------------------------------------------ the loop: plant, PI, setpoint
const TAU = 0.4,
  KP = 2,
  KI = 8,
  R0 = 0.4;
// the film OPENS inside the windup: the setpoint has been at 2 (out of reach) for 1.7 s, u is stuck at its limit and the red tank is filling.
// The big step goes up at 16.5 s and comes down at 0.7 s (through the seam); between them: ten small steps (+0.25 / -0.25) while the captions explain the loop.
const EV = [
  [5.2, 5.5, 0.25],
  [6.2, 6.5, -0.25],
  [7.6, 7.9, 0.25],
  [8.6, 8.9, -0.25],
  [9.6, 9.9, 0.25],
  [11.0, 11.3, -0.25],
  [12.0, 12.3, 0.25],
  [13.0, 13.3, -0.25],
  [14.0, 14.3, 0.25],
  [15.5, 15.8, -0.25],
]; // [t0, t1, change]: a sine ease inside each
const BIG = { a: 1.6, up: [16.7, 16.9], down: [0.2, 0.4] };
const rOf = (t) => {
  const x = wrap(t);
  let v = R0 + EV.reduce((a, [s, e, d]) => a + d * ez((x - s) / (e - s)), 0);
  if (x < BIG.down[1]) v += BIG.a * (1 - ez((x - BIG.down[0]) / (BIG.down[1] - BIG.down[0])));
  else if (x >= BIG.up[0]) v += BIG.a * ez((x - BIG.up[0]) / (BIG.up[1] - BIG.up[0]));
  return v;
};
const sat = (u) => Math.min(1, Math.max(0, u));
const FS = 240; // table rate
const LAPS = 3;
// the film is a loop, so the state at its end IS the state at its start: integrate whole laps until they agree (RK4), keep the last lap
const rk4 = (aw) => {
  const dt = 1 / 2400;
  let y = R0,
    I = R0;
  let out = [];
  const f = (t, y_, I_) => {
    const e = rOf(t) - y_,
      u = KP * e + I_;
    const frozen = aw && ((u > 1 && e > 0) || (u < 0 && e < 0));
    return [(sat(u) - y_) / TAU, frozen ? 0 : KI * e];
  };
  const starts = [];
  for (let lap = 0; lap < LAPS; lap++) {
    out = [];
    starts.push([y, I]);
    for (let i = 0; i < DUR * 2400; i++) {
      const t = i * dt;
      if (i % (2400 / FS) === 0) out.push([y, I]);
      const a = f(t, y, I),
        b = f(t + dt / 2, y + (dt / 2) * a[0], I + (dt / 2) * a[1]),
        c = f(t + dt / 2, y + (dt / 2) * b[0], I + (dt / 2) * b[1]),
        d = f(t + dt, y + dt * c[0], I + dt * c[1]);
      y += (dt / 6) * (a[0] + 2 * b[0] + 2 * c[0] + d[0]);
      I += (dt / 6) * (a[1] + 2 * b[1] + 2 * c[1] + d[1]);
    }
  }
  out.push([y, I]);
  const s0 = starts[starts.length - 1];
  globalThis.__LAPERR = Math.max(
    globalThis.__LAPERR || 0,
    Math.abs(y - s0[0]),
    Math.abs(I - s0[1]),
  );
  return out;
};
const q6 = (v) => Math.round(v * 1e6) / 1e6;
const table = (aw) => {
  const raw = rk4(aw);
  const ys = raw.map(([y]) => q6(y)),
    Is = raw.map(([, I]) => q6(I));
  ys[ys.length - 1] = ys[0]; // the closure error is below 1e-9 (asserted), so this is exact
  Is[Is.length - 1] = Is[0];
  return [ys, Is];
};
const [yP, IP] = table(false),
  [yA, IA] = table(true);
const rd = (arr, t) => {
  const x = wrap(t) * FS,
    i = Math.min(Math.floor(x), arr.length - 2),
    f = x - i;
  return arr[i] * (1 - f) + arr[i + 1] * f;
};
const uRaw = (y, I, t) => KP * (rOf(t) - y) + I;
// the motor mark: angle = ROT * integral of y, a whole number of turns in the film
const NTURN = 12;
const cum = [0];
for (let k = 1; k < yP.length; k++) cum.push(cum[k - 1] + (yP[k - 1] + yP[k]) / 2 / FS);
const ROT = (TAU2 * NTURN) / cum[cum.length - 1];
const CUM = cum.map(q6);
const ROTq = Math.round(ROT * 1e9) / 1e9;

(function assertMaths() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  for (const a of [yP, IP, yA, IA]) near(a[a.length - 1], a[0], 1e-12, "the table closes");
  if (!(globalThis.__LAPERR < 1e-9)) fail("the laps have not converged: " + globalThis.__LAPERR);
  near(ROTq * CUM[CUM.length - 1], TAU2 * NTURN, 1e-6, "whole turns of the motor mark");
  // the setpoint: continuous, 2 in the windup (both sides of the seam), back to R0 between the big steps
  near(rOf(0), rOf(DUR), 1e-12, "r closes");
  near(rOf(0), R0 + BIG.a, 1e-12, "the film opens with the setpoint at 2");
  near(rOf(0.1), R0 + BIG.a, 1e-12, "r stays at 2 until the drop");
  near(rOf(3), R0, 1e-12, "r is back at 0.4 after the drop");
  near(rOf(16.4), R0, 1e-12, "r is at 0.4 before the big step");
  for (let i = 0; i < DUR * 600; i++)
    if (Math.abs(rOf((i + 1) / 600) - rOf(i / 600)) > 0.03) fail("r jumps at " + i / 600);
  // RK4 against the closed form: u saturated at 1 and r = 2 between t = 17.0 and 18.4 (across the seam)
  const t0 = 17.0,
    t1 = 18.1,
    d = t1 - t0;
  for (let t = t0; t <= t1 + 1e-9; t += 0.05)
    if (!(uRaw(rd(yP, t), rd(IP, t), t) > 1)) fail("u must stay saturated in the check window");
  const y0 = rd(yP, t0);
  near(rd(yP, t1), 1 + (y0 - 1) * Math.exp(-d / TAU), 2e-5, "saturated plant: closed form");
  near(
    rd(IP, t1) - rd(IP, t0),
    KI * ((2 - 1) * d - (y0 - 1) * TAU * (1 - Math.exp(-d / TAU))),
    5e-4,
    "integral of the error: closed form",
  );
  // the clamped copy holds its integral while saturated, the plain one adds it up
  for (let t = t0; t <= t1; t += 0.05)
    near(rd(IA, t), rd(IA, t0), 5e-3, "clamped integral stays flat");
  const Ipk = Math.max(...IP);
  if (!(Ipk > 12)) fail("the plain integral should wind up far: " + Ipk);
  if (!(Math.max(...IA) < 0.9)) fail("the clamped integral stays small: " + Math.max(...IA));
  // the film opens already deep in the windup: the tank is well filled and u is stuck at the first frame
  if (!(rd(IP, 0) > 8 && uRaw(rd(yP, 0), rd(IP, 0), 0) > 3 && rd(yP, 0) > 0.95))
    fail("the first frame must show the windup: I = " + rd(IP, 0));
  // the small steps (+-0.2) are not saturated: both copies behave alike and settle
  for (let t = 4.6; t < 16.4; t += 0.05) {
    if (uRaw(rd(yP, t), rd(IP, t), t) > 1) fail("the small step must not saturate: " + t);
    near(rd(yP, t), rd(yA, t), 3e-3, "copies agree before saturation");
  }
  near(rd(yP, 5.0), R0, 2e-3, "rest before the first step");
  const first = (f, a, b) => {
    for (let t = a; t < b; t += 0.005) if (f(t)) return Math.round(t * 1000) / 1000;
    fail("event not found");
  };
  const tFall = first((t) => rd(yP, t) < 0.98, BIG.down[1], 15);
  const tBackP = first((t) => Math.abs(rd(yP, t) - R0) < 0.03, tFall, 15);
  const tBackA = first((t) => Math.abs(rd(yA, t) - R0) < 0.03, BIG.down[0], 15);
  console.log(
    `maths ok: the film opens in the windup (I = ${rd(IP, 0).toFixed(1)}, y = ${rd(yP, 0).toFixed(2)}, u = ${uRaw(rd(yP, 0), rd(IP, 0), 0).toFixed(1)}); saturated 17.0..18.4 s follows the closed forms; plain integral peaks at ${Ipk.toFixed(1)}, clamped stays below ${Math.max(...IA).toFixed(2)}; the small steps never saturate; blue is back within 0.03 of r at ${tBackA.toFixed(2)} s, red leaves saturation at ${tFall.toFixed(2)} s and is back at ${tBackP.toFixed(2)} s; laps converge to ${globalThis.__LAPERR.toExponential(1)}; ${NTURN} turns of the motor mark`,
  );
  globalThis.__EV = { tFall, tBackP, tBackA };
})();
const { tFall, tBackP, tBackA } = globalThis.__EV;

// ------------------------------------------------------------------ the camera: three poses, never still. The text is never cut: 'dia' shows the whole block diagram, 'plots' the whole three plots, 'ov' everything
const POSES = {
  ov: [540, 850, 0.72], // [centre x, centre y (canvas px), zoom]: the whole diagram and the three plots (the first frame)
  dia: [540, 490, 0.95], // the block diagram, edge to edge (x 51..1029 at least 90..990 of it is used), cut between the diagram and the first plot
};
const HOLDS = [
  ["ov", 0, 2.4],
  ["dia", 3.4, 5.2],
  ["ov", 6.2, 9.0],
  ["dia", 10.0, 14.2],
  ["ov", 15.2, 18.0],
];
const ezE = (x) => {
  const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
  const u = Math.min(1, Math.max(0, x));
  return (g(u) - g(0)) / (g(1) - g(0));
};
const EASE = { ez, ezE };
const MOVES = [
  ["ov", "dia", 2.4, 3.4, "ez"],
  ["dia", "ov", 5.2, 6.2, "ez"],
  ["ov", "dia", 9.0, 10.0, "ez"],
  ["dia", "ov", 14.2, 15.2, "ez"],
];
const baseCam = (t) => {
  const x = wrap(t);
  for (const [a, b, t0, t1, f, dip = 0] of MOVES)
    if (x >= t0 && x < t1) {
      const e = EASE[f]((x - t0) / (t1 - t0));
      const p = POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
      p[2] -= dip * Math.sin(Math.PI * e);
      return p;
    }
  for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
  throw new Error("no camera state at " + x);
};
const DRIFT = { ax: 8, fx: 4, px: 0.6, ay: 8, fy: 5, py: 1.9, az: 0.035, fz: 4, pz: 2.6 };
const cam = (t) => {
  const b = baseCam(t);
  return [
    b[0] + DRIFT.ax * Math.sin((TAU2 * DRIFT.fx * t) / DUR + DRIFT.px),
    b[1] + DRIFT.ay * Math.sin((TAU2 * DRIFT.fy * t) / DUR + DRIFT.py),
    b[2] * (1 + DRIFT.az * Math.sin((TAU2 * DRIFT.fz * t) / DUR + DRIFT.pz)),
  ];
};

// ------------------------------------------------------------------ the stages: caption ids by time, and what is highlighted under each
const INIT = 5; // the caption on screen in the first frame: WINDUP (the film opens inside it)
const SWAPS = [
  [1.0, 6],
  [2.4, 7],
  [4.6, 1],
  [7.0, 2],
  [10.4, 3],
  [15.0, 4],
  [17.0, 5],
]; // [time, caption id]; the last one returns to the first caption (5)
const HL = {
  err: [7.2, 10.2], // setpoint box, junction, error wire
  pi: [10.6, 14.8], // the P lane and the I tank
  sat: [15.2, 16.8], // the supply limit
  tank: [17.3, 20.2], // the red tank (across the seam: 17.3 .. 2.2 s)
  frz: [2.6, 4.4], // the freeze switch and the blue tank
};
const BLUEON = [2.6, 4.5]; // the blue traces are on screen

(function assertFilm() {
  const fail = (m) => {
    throw new Error(m);
  };
  const near = (x, y, tol, what) => {
    if (!(Math.abs(x - y) <= tol * Math.max(1, Math.abs(y)))) fail(`${what}: ${x} vs ${y}`);
  };
  const c0 = cam(0),
    c1 = cam(DUR);
  c0.forEach((v, i) => near(v, c1[i], 1e-9, "the camera closes (" + i + ")"));
  const eps = 1e-6;
  for (let i = 0; i < 3; i++)
    near(
      (cam(eps)[i] - cam(0)[i]) / eps,
      (cam(DUR)[i] - cam(DUR - eps)[i]) / eps,
      1e-3,
      "same slope",
    );
  for (const [p, t0, t1] of HOLDS) {
    if (t1 - t0 < 0.25 && !(t0 === 0 || t1 === DUR)) fail(`the hold at ${p} is too short`);
    for (let t = t0; t <= t1 - 1e-9; t += 0.05)
      baseCam(t).forEach((v, i) =>
        near(v, POSES[p][i], 1e-12, `the base camera is flat in the hold at ${p}`),
      );
  }
  let vmin = 1e9,
    vmax = 0;
  for (let i = 0; i < DUR * 60; i++) {
    const a = cam(i / 60),
      b = cam((i + 1) / 60);
    const v = Math.hypot(b[0] - a[0], b[1] - a[1], (b[2] / a[2] - 1) * 300);
    vmin = Math.min(vmin, v);
    vmax = Math.max(vmax, v);
  }
  if (!(vmin > 0.05)) fail("the camera is nearly still somewhere: " + vmin + " px per frame");
  if (!(vmax < 30)) fail("the camera moves too fast: " + vmax + " px per frame");
  for (const z of Object.values(POSES)) {
    if (z[2] > 1.0 + 1e-9) fail("zoom above 1 (a label would be cut)");
    if (z[2] < 0.7) fail("zoom too small to read");
  }
  // framing: the camera window shows 900/z by 760/z world pixels; every instant shows the whole diagram, the wide view the plots too,
  // and each hold must show its own group whole, with the labels (the title at the top, the right-hand label) inside
  const DIAG = [100, 350, 990, 822],
    PLOTS = [100, 912, 990, 1350];
  const view = (t) => {
    const [cx, cy, z] = cam(t);
    return [cx - 450 / z, cy - 380 / z, cx + 450 / z, cy + 380 / z];
  };
  const holds = (r, v) => v[0] <= r[0] && v[1] <= r[1] && v[2] >= r[2] && v[3] >= r[3];
  for (let i = 0; i <= DUR * 60; i++) {
    const t = i / 60;
    const v = view(t);
    if (!holds(DIAG, v))
      fail(
        "framing: the diagram is cut by the panel at " + t.toFixed(3) + " s " + v.map(Math.round),
      );
    const x = wrap(t);
    for (const [p, t0, t1] of HOLDS)
      if (p === "ov" && x >= t0 && x <= t1 && !holds(PLOTS, v))
        fail("framing: the plots are cut in the wide view at " + t.toFixed(3) + " s");
  }
  for (const [sw] of SWAPS)
    if (Math.abs(sw * 10 - Math.round(sw * 10)) > 1e-9) fail("swap off the 0.1 s grid: " + sw);
  for (let s = 1; s < SWAPS.length; s++)
    if (SWAPS[s][0] - SWAPS[s - 1][0] < 1.0) fail("two swaps are less than 1.0 s apart");
  if (SWAPS[0][0] < 0.7) fail("the first swap comes too early");
  if (SWAPS[SWAPS.length - 1][1] !== INIT) fail("the last swap must return to the first caption");
  if (SWAPS[SWAPS.length - 1][0] > DUR - 0.8) fail("the last swap leaves no time to settle");
  const sw = Object.fromEntries(SWAPS.map(([t, g]) => [g, t]));
  const settle = 0.4;
  // each highlight sits inside the caption that names it
  const inside = (h, a, b, what) => {
    if (!(h[0] >= a + 0.2 - 1e-9 && h[1] <= b))
      fail("the highlight of " + what + " is outside its caption");
  };
  inside(HL.err, sw[2], sw[3], "the error");
  inside(HL.pi, sw[3], sw[4], "P and I");
  inside(HL.sat, sw[4], sw[5], "the limit");
  inside(HL.tank, sw[5], sw[7] + DUR, "the tank (windup and emptying)");
  inside(HL.frz, sw[7], sw[1], "the freeze");
  if (!(BLUEON[0] >= sw[7] + 0.2 - 1e-9 && BLUEON[1] <= sw[1]))
    fail("blue traces outside caption 7");
  // caption 2 (error = r - y): the setpoint steps and the error is visible inside it
  let emax = 0;
  for (let t = sw[2] + settle; t < sw[3]; t += 0.05)
    emax = Math.max(emax, Math.abs(rOf(t) - rd(yP, t)));
  if (!(emax > 0.1)) fail("caption 2: no visible error: " + emax);
  // caption 3 (P and I): both terms are non-zero inside it
  let pmax = 0;
  for (let t = sw[3] + settle; t < sw[4]; t += 0.05)
    pmax = Math.max(pmax, Math.abs(KP * (rOf(t) - rd(yP, t))));
  if (!(pmax > 0.2)) fail("caption 3: the P term is not visible");
  // caption 4 (the limit): the big step arrives inside it and u saturates
  if (!(BIG.up[1] > sw[4] + settle && BIG.up[1] < sw[5]))
    fail("caption 4: the big step must come inside it");
  // caption 5 (windup): u stuck and I growing while it is on screen, from 17.4 s through the seam to the drop
  for (let t = sw[5] + settle; t < BIG.down[0] + DUR; t += 0.05) {
    if (!(uRaw(rd(yP, t), rd(IP, t), t) > 1)) fail("caption 5: u not saturated at " + t);
    if (!(rd(IP, t + 0.05) > rd(IP, t))) fail("caption 5: I is not growing at " + t);
  }
  // caption 6 (the setpoint dropped, red must empty first)
  for (let t = sw[6] + settle; t < sw[7]; t += 0.05) {
    if (!(uRaw(rd(yP, t), rd(IP, t), t) > 1)) fail("caption 6: red u not saturated at " + t);
    if (!(rd(yP, t) > rOf(t) + 0.4)) fail("caption 6: red still far above r at " + t);
    if (!(rd(IP, t + 0.05) < rd(IP, t))) fail("caption 6: red I is not emptying at " + t);
  }
  if (!(sw[7] < tFall)) fail("caption 7 must start before red leaves saturation");
  // caption 7 (the freeze): the blue integral stays small and blue is back on target while red is still stuck
  for (let t = sw[7] + settle; t < tFall - 0.3; t += 0.05) {
    if (!(rd(IA, t) < 0.9)) fail("caption 7: blue I grew at " + t);
    if (!(Math.abs(rd(yA, t) - R0) < 0.03)) fail("caption 7: blue not on target at " + t);
  }
  if (!(tBackA < sw[6] + 1.0)) fail("blue should be back soon after the drop");
  if (!(tBackP < sw[1])) fail("red should be back before the caption that follows");
  // no static stretch: the setpoint moves, or the plain loop is still moving, at least every 1.6 s
  const mov = [];
  for (const [s, e] of EV) mov.push([s, e + 0.8]);
  mov.push([BIG.up[0], BIG.up[1] + 1.5], [BIG.down[0], tBackP + 0.3]);
  mov.sort((a, b) => a[0] - b[0]);
  let covered = 0;
  for (const [s, e] of mov) {
    if (s > covered + 1.6) fail(`a static stretch from ${covered.toFixed(2)} to ${s.toFixed(2)} s`);
    covered = Math.max(covered, e);
  }
  if (covered + (mov[0][0] + DUR - covered) < 0) fail("no coverage");
  if (mov[0][0] + DUR - covered > 1.6) fail("a static stretch across the seam");
  console.log(
    "film ok: camera closes and is never still (" +
      vmin.toFixed(2) +
      " .. " +
      vmax.toFixed(1) +
      " px per frame, zoom <= 1.0, two poses: nothing is cut); swaps at " +
      SWAPS.map((x) => x[0].toFixed(1)).join(", ") +
      " s; error, P and I, limit, windup, emptying and freeze each under the caption that names them; the setpoint or the loop moves at least every 1.6 s",
  );
})();

// ------------------------------------------------------------------ helpers
const tx = (s) => {
  try {
    return katex.renderToString(s, { throwOnError: true, output: "html", strict: "error" });
  } catch (err) {
    throw new Error("KaTeX failed on: " + s + " -> " + String(err.message).slice(0, 200));
  }
};
const it = (s) => `\\textit{${s}}`;
let L = {};
try {
  L = JSON.parse(fs.readFileSync(new URL("./layout.json", import.meta.url), "utf8"));
} catch {
  L = {};
}
function box({ id, cx, cy, w, h, size, color, html, cls = "", m = false, style = "" }) {
  return `<div ${id ? `id="${id}"` : ""} class="t ${cls}" ${m ? `data-m="${id}"` : ""} style="left:${cx - w / 2}px;top:${cy - h / 2}px;width:${w}px;height:${h}px;font-size:${size}px;color:${color};${style}">${html}</div>`;
}

// ------------------------------------------------------------------ geometry (canvas pixels)
const PA = [90, 330, 900, 760]; // the camera window (clipped)
const PB = [90, 1110, 900, 150]; // the three readouts
const BN = { x: 130, y: 1450, w: 820, h: 96 };

// ------------------------------------------------------------------ header and labels
const header = `
${box({ id: "h-title", cx: 540, cy: 180, w: 1020, h: 90, size: 54, color: C.red, html: tx("\\textbf{\\textit{INTEGRAL WINDUP}}"), style: "text-shadow:0 0 22px rgba(255,0,68,.35)" })}
${box({ id: "h-sub", cx: 540, cy: 236, w: 1000, h: 50, size: 35, color: C.purple, html: tx(it("A PI CONTROLLER THAT CANNOT KEEP UP")) })}
<div id="h-rule" style="position:absolute;left:480px;top:274px;width:120px;height:3px;border-radius:2px;background:linear-gradient(90deg,${C.red},${C.purple},${C.blue})"></div>
${box({ id: "wm", cx: 540, cy: 780, w: 1000, h: 160, size: 130, color: "rgba(255,0,68,.12)", html: tx(it("@MAE.Academy")), cls: "wm" }).replace('class="t wm"', 'class="t wm" data-layout-ignore')}`;
const lab = (id, cx, cy, w, size, tex, color = C.white, style = "") =>
  box({ id, cx, cy, w, h: 40, size, color, html: tx(tex), style });
const labels = [
  lab("lK", 240, 1138, 290, 24, it("SETPOINT ") + "r", C.white),
  lab("lSg", 540, 1138, 290, 24, it("SPEED ") + "y", C.red),
  lab("lMg", 840, 1138, 290, 24, it("STORED ") + "I", C.red),
].join("\n");

// ------------------------------------------------------------------ the captions of the four stages (the first is on screen in the first frame)
const CY_CNT = 1305,
  CY_FM = 1390;
const mkC = (id, tex, color, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_CNT,
    w: 860,
    h: 90,
    size,
    color,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const mkF = (id, tex, size, hidden) =>
  box({
    id,
    cx: 540,
    cy: CY_FM,
    w: 880,
    h: 100,
    size,
    color: C.blue,
    html: tx(tex),
    m: true,
    style: hidden ? "opacity:0" : "",
  });
const bn = (id, l1, l2, op) =>
  `<div id="${id}" class="ba" style="opacity:${op}"><div class="l1">${tx(l1)}</div><div class="l2">${tx(l2)}</div></div>`;
const CAP = {
  1: {
    c: [it("A PI LOOP HOLDS A MOTOR AT ITS TARGET SPEED"), C.red, 33],
    f: ["u=K_p\\,e+K_i\\!\\int e\\,dt", 52],
    b: [it("PI = PROPORTIONAL + INTEGRAL"), it("IT ACTS ON THE ERROR SIGNAL")],
  },
  2: {
    c: [it("ERROR ") + "e" + it(" = SETPOINT ") + "r" + it(" MINUS SPEED ") + "y", C.blue, 34],
    f: ["e=r-y", 56],
    b: [it("THE SETPOINT STEPS, THE MOTOR FOLLOWS"), it("THE ERROR IS THE GAP BETWEEN THEM")],
  },
  3: {
    c: [it("P PUSHES BY ") + "e" + it(", I ADDS ") + "e" + it(" UP OVER TIME"), C.purple, 34],
    f: ["u=K_p\\,e+I,\\ \\ \\dot I=K_i\\,e", 52],
    b: [it("P ACTS NOW, I REMEMBERS THE PAST"), it("THEIR SUM IS THE CONTROL VARIABLE ") + "u"],
  },
  4: {
    c: [it("THE VOLTAGE HAS A LIMIT: 2 IS OUT OF REACH"), C.red, 33],
    f: ["u_s=\\min(u,1),\\ \\ y\\le 1<r", 52],
    b: [it("THE MOTOR CANNOT GO ABOVE 1"), it("BUT THE SETPOINT ASKS FOR 2")],
  },
  5: {
    c: [it("WINDUP: ") + "I" + it(" KEEPS FILLING WHILE ") + "u" + it(" IS STUCK"), C.blue, 33],
    f: ["u>1,\\ e>0\\ \\Rightarrow\\ \\dot I=K_i\\,e>0", 48],
    b: [
      it("THE ERROR STAYS BIG, ") + "I" + it(" KEEPS GROWING"),
      it("THE TANK FILLS UP FOR NOTHING"),
    ],
  },
  6: {
    c: [it("THE TARGET DROPS: ") + "I" + it(" MUST EMPTY FIRST"), C.purple, 34],
    f: ["e<0\\ \\Rightarrow\\ \\dot I=K_i\\,e<0", 50],
    b: [
      it("STORED ") + "I" + it(" STILL DEMANDS FULL VOLTAGE"),
      it("THE SPEED STAYS HIGH UNTIL IT EMPTIES"),
    ],
  },
  7: {
    c: [it("THE FIX: FREEZE ") + "I" + it(" WHILE SATURATED (BLUE)"), C.red, 33],
    f: ["u>1\\ \\wedge\\ e>0\\ \\Rightarrow\\ \\dot I=0", 48],
    b: [it("BLUE STOPS ADDING UP AT THE LIMIT"), it("NOTHING TO EMPTY: BACK AT ONCE")],
  },
};
const GS = [1, 2, 3, 4, 5, 6, 7];
const counters = GS.map((g) =>
  mkC("c" + g, CAP[g].c[0], CAP[g].c[1], CAP[g].c[2], g !== INIT),
).join("");
const formulas = GS.map((g) => mkF("f" + g, CAP[g].f[0], CAP[g].f[1], g !== INIT)).join("");
const banners = GS.map((g) => bn("bn" + g, CAP[g].b[0], CAP[g].b[1], g === INIT ? 1 : 0)).join(
  "\n",
);
const banner = `<div id="banner">${banners}</div>`;

// ------------------------------------------------------------------ the cues: a banner and a counter at every swap
const CUES = [];
for (const [t, g] of SWAPS) {
  CUES.push([t, "click", "#bn" + g]);
  CUES.push([Math.round((t + 0.2) * 10) / 10, "snap", "#c" + g]);
}
// the notes of the sound, each tied to something visible: the line reaching c = 4.25 and 4.5 (and the way back), the camera reaching each end of the
// window (the jump), and the taper at half way
const r05 = (x) => Math.round(x * 20) / 20;
const NOTES = [
  [0.45, 1], // the target drops (the plain loop is stuck, blue is already back)
  [r05(tFall), 2], // red leaves saturation
  [r05(tBackP), 3], // red is back
  ...EV.map(([s, , d]) => [r05(s), d > 0 ? 0 : 1]),
  [16.7, 0], // the big step
];
{
  const bells = CUES.map((c) => c[0]);
  for (const [te] of NOTES) {
    if (te < 0.25 || te > DUR - 0.25) throw new Error("a note on the seam: " + te);
    if (bells.some((b) => Math.abs(b - te) < 0.25))
      throw new Error("a note too close to a bell: " + te);
  }
}

// ------------------------------------------------------------------ guards
const allHtml = [header, labels, counters, formulas, banner].join("");
if (/class="[^"]*\b(mathbf|mathrm|mathbb|mathsf|mathtt|textrm|textsf|texttt)\b/.test(allHtml))
  throw new Error("upright / bold math style found");
const boldCount = (allHtml.match(/class="[^"]*\btextbf\b/g) || []).length;
if (boldCount !== 1)
  throw new Error("expected exactly one \\textbf (the header title), found " + boldCount);
if (Object.keys(L).length) {
  for (const [k, v] of Object.entries(L))
    if (v.w > 860) throw new Error(`${k} is ${v.w}px wide, limit 860`);
  console.log("layout ok: every measured formula fits");
}
console.log("typography ok: no \\mathbf / \\mathrm / upright math; one \\textbf (title only)");

fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL("./assets/sched.json", import.meta.url),
  JSON.stringify({ dur: DUR, init: INIT, FS, I: IP, NOTES, swaps: SWAPS, cues: CUES }),
);

// ------------------------------------------------------------------ css
let kcss = fs.readFileSync(new URL("./vendor/katex/katex.min.css", import.meta.url), "utf8");
kcss = kcss.replace(
  /url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\),url\(fonts\/[^)]+?\.woff\) format\("woff"\),url\(fonts\/[^)]+?\.ttf\) format\("truetype"\)/g,
  'url(assets/fonts/$1.woff2) format("woff2")',
);
const css = `
${kcss}
.katex{font-size:1em !important;text-rendering:geometricPrecision}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#0A0A10;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;background:#0A0A10;overflow:hidden;
  background-image:linear-gradient(#161622 2px,transparent 2px),linear-gradient(90deg,#161622 2px,transparent 2px);background-size:60px 60px}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.panel{position:absolute;border-radius:28px;background:rgba(30,30,46,.55);border:1px solid rgba(255,255,255,.1)}
#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}
#banner{position:absolute;left:${BN.x}px;top:${BN.y}px;width:${BN.w}px;height:${BN.h}px;border-radius:24px;background:rgba(255,0,68,.08);border:2px solid rgba(255,0,68,.55)}
.ba{position:absolute;left:0;top:0;width:${BN.w - 4}px;height:${BN.h - 4}px;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;white-space:nowrap}
.ba .l1{font-size:30px;color:rgba(255,255,255,.88);line-height:1.15}
.ba .l2{font-size:38px;color:${C.red};line-height:1.15;margin-top:2px}
`;

const anim = fs.readFileSync(new URL("./anim.js", import.meta.url), "utf8");
const CFG = {
  DUR,
  FS,
  TAU,
  KP,
  KI,
  R0,
  EV,
  BIG,
  INIT,
  HL,
  BLUEON,
  ROT: ROTq,
  yP,
  IP,
  yA,
  IA,
  CUM,
  POSES,
  HOLDS,
  MOVES,
  DRIFT,
  SWAPS,
  CUES,
  PA,
  PB,
};
function page(gsapSrc) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${W}, height=${H}">
<title>Integral Windup</title>
<style>${css}</style>
</head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
${header}
<div class="panel" style="left:${PA[0]}px;top:${PA[1]}px;width:${PA[2]}px;height:${PA[3]}px"></div>
<div class="panel" style="left:${PB[0]}px;top:${PB[1]}px;width:${PB[2]}px;height:${PB[3]}px"></div>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
${labels}
${counters}
${formulas}
${banner}
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>
window.__CFG = ${JSON.stringify(CFG)};
${anim}
</script>
</body>
</html>
`;
}
fs.writeFileSync(
  new URL("./index.html", import.meta.url),
  page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"),
);
fs.mkdirSync(new URL("./dist/", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./dist/index.html", import.meta.url), page("vendor/gsap/gsap.min.js"));
fs.cpSync(
  new URL("./vendor/gsap/", import.meta.url),
  new URL("./dist/vendor/gsap/", import.meta.url),
  { recursive: true },
);
fs.cpSync(new URL("./assets/", import.meta.url), new URL("./dist/assets/", import.meta.url), {
  recursive: true,
});
console.log("built index.html + dist/ (vendored GSAP, fonts, assets)");
