// SLIDE ζ FROM 0 TO 2 (18 s loop, light Liquid Glass): wn = 2, poles on the s-plane, the step response redrawn live; readouts zeta, %OS, Ts.
import { build, glass } from "../_liquid/page.mjs";
const DUR = 18.0, WN = 2;
// ---- the maths, checked against an RK4 integration of y'' + 2 zeta wn y' + wn^2 y = wn^2 (u = 1)
const resp = (z, t) => {
  if (Math.abs(z - 1) < 1e-3) return 1 - (1 + WN * t) * Math.exp(-WN * t);
  if (z < 1) { const s = z * WN, wd = WN * Math.sqrt(1 - z * z); return 1 - Math.exp(-s * t) * (Math.cos(wd * t) + (s / wd) * Math.sin(wd * t)); }
  const r = Math.sqrt(z * z - 1), p1 = WN * (z - r), p2 = WN * (z + r);
  return 1 - (p2 * Math.exp(-p1 * t) - p1 * Math.exp(-p2 * t)) / (p2 - p1);
};
function rk4(z, T, dt = 1e-4) {
  let y = 0, v = 0, pk = 0; const out = [];
  const f = (y_, v_) => [v_, WN * WN - 2 * z * WN * v_ - WN * WN * y_];
  for (let i = 0; i <= Math.round(T / dt); i++) {
    if (i % 100 === 0) out.push([i * dt, y]); pk = Math.max(pk, y);
    const k1 = f(y, v), k2 = f(y + 0.5 * dt * k1[0], v + 0.5 * dt * k1[1]), k3 = f(y + 0.5 * dt * k2[0], v + 0.5 * dt * k2[1]), k4 = f(y + dt * k3[0], v + dt * k3[1]);
    y += (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]); v += (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
  }
  return { out, pk };
}
const os = (z) => (z <= 0 ? 100 : z >= 1 ? 0 : 100 * Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z)));
let worst = 0;
for (const z of [0, 0.1, 0.3, 0.5, 0.707, 0.9, 0.999, 1, 1.001, 1.2, 1.5, 2]) {
  const { out, pk } = rk4(z, 10);
  let e = 0; for (const [t, y] of out) e = Math.max(e, Math.abs(y - resp(z, t)));
  worst = Math.max(worst, e);
  if (e > 5e-4) throw new Error(`closed form differs from the ODE at zeta = ${z}: ${e}`);
  if (z < 1 && Math.abs(100 * (pk - 1) - os(z)) > 0.08) throw new Error(`overshoot at zeta = ${z}: ${100 * (pk - 1)} vs ${os(z)}`);
  if (z >= 1 && pk > 1 + 1e-6) throw new Error("no overshoot expected at zeta = " + z);
}
if (Math.abs(os(Math.SQRT1_2) - 4.3214) > 1e-3) throw new Error("4.3 % at zeta = 0.707");
if (os(0) !== 100 || os(1) !== 0 || os(2) !== 0) throw new Error("overshoot at the marks");
// overshoot first hits zero at zeta = 1: it is positive for every zeta < 1 and decreases monotonically
for (let z = 0.001; z < 1; z += 0.001) if (!(os(z) > 0 && os(z + 0.001) <= os(z))) throw new Error("overshoot not positive/monotone below 1");
// poles: s = -zeta wn +- j wn sqrt(1 - zeta^2) (on the circle |s| = wn) for zeta <= 1, real -wn (zeta -+ sqrt(zeta^2 - 1)) above
for (const z of [0.3, 0.707, 0.95]) { const re = -z * WN, im = WN * Math.sqrt(1 - z * z); if (Math.abs(Math.hypot(re, im) - WN) > 1e-12) throw new Error("poles on the circle"); }
const p2 = (z) => WN * (z - Math.sqrt(z * z - 1)); if (Math.abs(p2(2) * WN * (2 + Math.sqrt(3)) - WN * WN) > 1e-9) throw new Error("product of poles = wn^2");
console.log(`maths ok: closed forms = RK4 at 12 values of zeta (worst ${worst.toExponential(1)}); %OS(0.707) = ${os(Math.SQRT1_2).toFixed(2)} %, %OS(0) = 100, %OS(1) = %OS(2) = 0 and first zero at zeta = 1; poles on |s| = 2 up to zeta = 1, product of the real poles = 4`);

// ---- the slider schedule (zeta keyframes, 0.25 s grid); eased between keys
const KEYS = [[0, 0], [1.0, 0], [4.0, 0.707], [5.5, 0.707], [7.5, 1], [9.0, 1], [11.5, 2], [13.0, 2], [17.0, 0], [18.0, 0]];
const T = { m1: 4.0, m2: 7.5, m3: 11.5, quiz: 15.0, reset: 17.0, stages: [1.0, 4.0, 5.5, 7.5, 9.0, 11.5, 13.0, 15.0, 17.0] };
for (const k of KEYS) if (Math.abs(k[0] * 4 - Math.round(k[0] * 4)) > 1e-9) throw new Error("off the 0.25 s grid");
if (KEYS[0][1] !== KEYS[KEYS.length - 1][1] || KEYS[0][0] !== 0 || KEYS[KEYS.length - 1][0] !== DUR) throw new Error("the slider must close");
const GEO = { plane: { x: 60, y: 270, w: 960, h: 440 }, step: { x: 60, y: 730, w: 960, h: 460 }, chips: [60, 390, 720].map((x) => ({ x, y: 1210, w: 300, h: 110 })), slider: { x: 60, y: 1340, w: 960, h: 140 }, banner: { x: 130, y: 1540, w: 820, h: 130 } };
const panels = glass("", GEO.plane.x, GEO.plane.y, GEO.plane.w, GEO.plane.h, 44) + glass("", GEO.step.x, GEO.step.y, GEO.step.w, GEO.step.h, 44) +
  GEO.chips.map((c) => glass("", c.x, c.y, c.w, c.h, 30, "chip")).join("") + glass("", GEO.slider.x, GEO.slider.y, GEO.slider.w, GEO.slider.h, 36, "chip") +
  glass("banner", GEO.banner.x, GEO.banner.y, GEO.banner.w, GEO.banner.h, 34, "chip", "border:2px solid rgba(255,0,68,.5);");
build({ dir: import.meta.url, title: "Slide zeta from 0 to 2", DUR, cfg: { T, GEO, KEYS, WN }, panels, sched: { T, KEYS } });
