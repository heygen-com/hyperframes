// LOW-PASS ORDER 1 vs 4, SAME CUTOFF. Butterworth, fc = 100 Hz. Input: a 25 Hz signal (amplitude 1) + noise (400, 600, 800 Hz, 0.20 each). Knob = order 1..4.
// Output drawn = steady-state sum of the components each scaled by |H(j w)| and shifted by arg H(j w), with H = wc^n / prod(s - s_k), s_k = wc exp(j pi (2k + n - 1) / (2n)), k = 1..n (Butterworth).
// Verified: |H(j wc)| = 1/sqrt(2) for n = 1..4; |H| = 1/sqrt(1 + (f/fc)^(2n)); and the drawn output equals an RK4 time-domain simulation of the same filter in state-space (controllable canonical form), after settling 0.3 s, error < 1e-6.
import { build, glass } from "../_liquid/page.mjs";
const FC = 100, WC = 2 * Math.PI * FC;
//H-BEGIN
const H = (n, f) => { const w = 2 * Math.PI * f; let re = 1, im = 0; const WC_ = 2 * Math.PI * 100; for (let k = 1; k <= n; k++) { const a = Math.PI * (2 * k + n - 1) / (2 * n), pr = WC_ * Math.cos(a), pi = WC_ * Math.sin(a), dr = -pr, di = w - pi, m = dr * dr + di * di; const q = [(re * dr + im * di) / m, (im * dr - re * di) / m]; re = q[0]; im = q[1]; } const s = Math.pow(WC_, n); return [re * s, im * s]; };
//H-END
for (let n = 1; n <= 4; n++) { const h = H(n, FC), mag = Math.hypot(h[0], h[1]); if (Math.abs(mag - Math.SQRT1_2) > 1e-9) throw new Error("-3 dB " + n); for (const f of [25, 400, 600, 800]) { const hh = H(n, f); if (Math.abs(Math.hypot(hh[0], hh[1]) - 1 / Math.sqrt(1 + Math.pow(f / FC, 2 * n))) > 1e-9) throw new Error("mag " + n + " " + f); } }
const TONES = [[25, 1.0, 0.0], [400, 0.2, 0.9], [600, 0.2, 2.1], [800, 0.2, 4.0]];
const yss = (n, t) => TONES.reduce((s, [f, a, ph]) => { const h = H(n, f), m = Math.hypot(h[0], h[1]), ar = Math.atan2(h[1], h[0]); return s + a * m * Math.sin(2 * Math.PI * f * t + ph + ar); }, 0);
const xin = (t) => TONES.reduce((s, [f, a, ph]) => s + a * Math.sin(2 * Math.PI * f * t + ph), 0);
// state space: polynomial denominator d(s) = prod (s - s_k) -> real coefficients; controllable canonical form
const polyCoef = (n) => { let c = [[1, 0]]; for (let k = 1; k <= n; k++) { const a = Math.PI * (2 * k + n - 1) / (2 * n), pr = WC * Math.cos(a), pi = WC * Math.sin(a); const nc = new Array(c.length + 1).fill(0).map(() => [0, 0]); c.forEach(([r, i], j) => { nc[j + 1][0] += r; nc[j + 1][1] += i; nc[j][0] += -(pr * r - pi * i); nc[j][1] += -(pr * i + pi * r); }); c = nc; } return c.map((x) => x[0]); };   // c[j] coefficient of s^j
let worst = 0;
for (let n = 1; n <= 4; n++) {
  const c = polyCoef(n), h = 2e-6; let x = new Array(n).fill(0);
  const f = (x, u) => { const d = new Array(n); for (let i = 0; i < n - 1; i++) d[i] = x[i + 1]; let s = 0; for (let i = 0; i < n; i++) s += c[i] * x[i]; d[n - 1] = u - s; return d; };
  const nn = Math.round(0.4 / h);
  for (let i = 0; i < nn; i++) { const t = i * h, u0 = xin(t), u1 = xin(t + h / 2), u2 = xin(t + h);
    const k1 = f(x, u0), k2 = f(x.map((v, j) => v + h / 2 * k1[j]), u1), k3 = f(x.map((v, j) => v + h / 2 * k2[j]), u1), k4 = f(x.map((v, j) => v + h * k3[j]), u2);
    x = x.map((v, j) => v + h / 6 * (k1[j] + 2 * k2[j] + 2 * k3[j] + k4[j]));
    if (t > 0.3 && i % 200 === 0) worst = Math.max(worst, Math.abs(Math.pow(WC, n) * x[0] - yss(n, t + h))); }
}
if (worst > 1e-5) throw new Error("steady state vs RK4: " + worst);
const g = (n, f) => Math.hypot(...H(n, f));
console.log(`maths ok: Butterworth |H| = 1/sqrt(1+(f/fc)^2n), -3 dB at 100 Hz for n = 1..4; drawn output = RK4 of the filter (max error ${worst.toExponential(1)}); noise at 400 Hz: x${g(1, 400).toFixed(3)} (n=1), x${g(2, 400).toFixed(3)}, x${g(3, 400).toFixed(4)}, x${g(4, 400).toFixed(4)} (n=4); 25 Hz signal: x${g(1, 25).toFixed(3)} .. x${g(4, 25).toFixed(4)}`);
const DUR = 12;
const T = { s0: 0.3, s1: 7.0, ans: 8.0, ret0: 10.0, ret1: 11.7, rule1: 10.35 };
const GEO = { A: { x: 32, y: 520, w: 1016, h: 395 }, B: { x: 32, y: 935, w: 1016, h: 505 } };
const NOBLUR = "<style>.glass{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.82) 0%,rgba(255,255,255,.58) 48%,rgba(255,255,255,.68) 100%)}</style>";
const panels = NOBLUR + Object.values(GEO).map((z) => glass("", z.x, z.y, z.w, z.h, 44)).join("");
build({ dir: import.meta.url, title: "Same cutoff, order 1 vs 4 (low-pass)", DUR, cfg: { T, GEO }, panels, sched: { T, LEAD: 0 } });
console.log("DUR", DUR, JSON.stringify(T));
