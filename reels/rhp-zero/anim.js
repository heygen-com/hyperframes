// RHP ZERO: dark high-contrast 2D reel. All curves from the closed forms asserted in build.mjs.
const { T, TMAX, TZ, TAU0, R1, YMIN, TMIN } = window.__CFG;
const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1476, handleAlpha: 0.001, handleSize: 34, noWash: true });
const { clamp, ez, seg, lerp, txt, ctx, glow, dot, expr, rrect } = V;
const DUR = V.DUR, RED = "#FF0044", BLUE = "#0088FF", PUR = "#B026FF", WHITE = "#F6F7FF", GREY = "rgba(246,247,255,.62)", BG = "#0A0A10";
const U = { upright: true, bold: true }, UN = { upright: true };
const y1 = (t) => 1 - Math.exp(-t) - 2 * t * Math.exp(-t), y2 = (t) => 1 - Math.exp(-t);
// plot geometry (1080 x 1920)
const X0 = 130, KX = 870 / TMAX, Y0 = 940, KY = 425, TOP = 430, BOT = 1110;
const px = (t) => X0 + KX * t, py = (v) => Y0 - KY * v;
// cursor (simulation time)
const tauLoop = (t) => TAU0 - R1 * (DUR - t);                                    // after the wrap: reaches 0.30 exactly at t = DUR (same slope as the start)
function tau(t) {
  if (t >= T.wrap) return Math.max(0, tauLoop(t));
  if (t <= (TZ - TAU0) / R1) return TAU0 + R1 * t;
  const t1 = (TZ - TAU0) / R1, k = (TMAX - TZ) / (T.run1 - t1); return Math.min(TMAX, TZ + k * (t - t1));
}
const win = (t, a0, a1, b0, b1) => seg(t, a0, a1) * (1 - seg(t, b0, b1));
function curve(pts, color, w, a, dash) { glow(pts, color, w, a, 0, dash); }
function trace(f, t0, t1, n = 240) { const p = []; const N = Math.max(2, Math.ceil(n * (t1 - t0) / TMAX)); for (let i = 0; i <= N; i++) { const t = t0 + (t1 - t0) * i / N; p.push([px(t), py(f(t))]); } return p; }
function drawPlot(t) {
  const P = tau(t), wrapFade = t >= T.wrap ? 1 - seg(t, T.wrap, T.wrap + 0.3) : 1;     // the part of the curve beyond the live cursor fades while the loop wraps
  // axes
  ctx.save(); ctx.strokeStyle = "rgba(246,247,255,.38)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(X0 - 12, Y0); ctx.lineTo(X0 + 870 + 24, Y0); ctx.moveTo(X0, TOP); ctx.lineTo(X0, BOT); ctx.stroke(); ctx.restore();
  { ctx.save(); ctx.strokeStyle = "rgba(246,247,255,.78)"; ctx.lineWidth = 9; ctx.setLineDash([26, 14]); ctx.lineDashOffset = -80 * t; ctx.beginPath(); ctx.moveTo(X0, py(1)); ctx.lineTo(X0 + 870, py(1)); ctx.stroke(); ctx.restore(); }   // marching dashes: 80 px/s = 2 periods (40 px) per second, periodic over DUR = 13 s (26 periods)                 // the command: +1
  txt("+1", 82, py(1), 50, WHITE, 1, U); txt("0", 88, Y0, 46, GREY, 1, U);
  ["1", "2", "3", "4", "5 s"].forEach((s, i) => txt(s, px(i + 1), 1152, 44, GREY, 1, U));
  // full curve (visible while the run is complete and fading at the wrap), live prefix, and the red area below zero
    if (t >= T.wrap) { const a = wrapFade; if (a > 0.003) curve(trace(y1, P, TMAX), RED, 11, a); }
  const pre = Math.min(P, TMAX);
  if (pre > 0.002) {
    const e = Math.min(pre, TZ), pts = trace(y1, 0, e, 480); ctx.save(); ctx.globalAlpha = 0.34; ctx.fillStyle = RED; ctx.beginPath(); ctx.moveTo(px(0), Y0); pts.forEach(([x, y]) => ctx.lineTo(x, y)); ctx.lineTo(px(e), Y0); ctx.closePath(); ctx.fill(); ctx.restore();
    curve(trace(y1, 0, pre, 480), RED, 11, 1);
  }
  // payoff: the comparison step response of (1 + s)/(s + 1)^2 = 1/(s + 1)
  const pb = TMAX * seg(t, T.pay0, T.pay0 + 1.0), ba = 1 - seg(t, T.pay1 - 0.05, T.pay1 + 0.1);
  if (pb > 0.01 && ba > 0.003) curve(trace(y2, 0, pb, 480), BLUE, 11, ba);
  // finale: two dots race along the two step responses (the red one dives first)
  const ra = seg(t, 11.0, 11.15) * (1 - seg(t, 11.85, 11.98));
  if (ra > 0.003) { const tr = 2.4 * clamp((t - 11.0) / 0.98); dot(px(tr), py(y2(tr)), 15, WHITE, ra); dot(px(tr), py(y2(tr)), 25, BLUE, 0.3 * ra); dot(px(tr), py(y1(tr)), 15, WHITE, ra); dot(px(tr), py(y1(tr)), 25, RED, 0.3 * ra); }
  // markers: minimum and zero crossing (alpha from the live cursor, so the wrap is seamless)
  const aMin = seg(P, 0.5, 0.62) * (t >= T.wrap ? wrapFade : 1), aZ = seg(P, TZ, TZ + 0.14) * (t >= T.wrap ? wrapFade : 1);
  if (aMin > 0.003) { dot(px(TMIN), py(YMIN), 13, WHITE, aMin); txt("−0.213", 352, py(YMIN) + 36, 52, RED, aMin, U); }
  if (aZ > 0.003) dot(px(TZ), Y0, 12, WHITE, aZ);
  // the cursor dot rides the tip of the live trace
  const da = t < 10.9 ? 1 : t < T.wrap ? 1 - seg(t, 10.9, 11.1) : seg(t, 12.3, 12.55);
  if (da > 0.003 && pre > 0.002) { dot(px(pre), py(y1(pre)), 15, WHITE, da); dot(px(pre), py(y1(pre)), 30 + 10 * Math.sin(2 * Math.PI * 2 * t * 13 / 13), RED, 0.3 * da); }
}
// lower zone: live read-out (true values), the model, then the payoff
function drawLower(t) {
  const P = tau(t), ra = (t < T.rd1 ? 1 - seg(t, T.rd1 - 0.2, T.rd1) : 0) + (t > 12.3 ? seg(t, 12.3, 12.55) : 0);
  if (ra > 0.003) { const v = y1(P); txt("t = " + P.toFixed(2) + " s", 130, 1290, 66, WHITE, ra, { ...U, align: "left" }); txt("y = " + (v < 0 ? "−" : "") + Math.abs(v).toFixed(3), 130, 1395, 66, v < 0 ? RED : BLUE, ra, { ...U, align: "left" }); }
  const fa = win(t, T.form0, T.form0 + 0.3, T.form1 - 0.25, T.form1);
  if (fa > 0.003) expr(["G(s) =", { f: ["1 − s", "(s + 1)²"] }], 540, 1340, 78, WHITE, fa);
  const pa = win(t, T.pay0, T.pay0 + 0.35, 11.75, T.pay1 + 0.05);
  if (pa > 0.003) {
    // s-plane: poles x at -1 (double), zero o at +1; right half plane tinted
    const cx = 250, cy = 1345, s = 100;
    ctx.save(); ctx.globalAlpha = pa; ctx.fillStyle = "rgba(255,0,68,.16)"; ctx.fillRect(cx, cy - 112, 170, 224); ctx.strokeStyle = "rgba(246,247,255,.55)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(cx - 175, cy); ctx.lineTo(cx + 170, cy); ctx.moveTo(cx, cy - 112); ctx.lineTo(cx, cy + 112); ctx.stroke();
    ctx.strokeStyle = BLUE; ctx.lineWidth = 8; ctx.lineCap = "round"; for (const q of [-1, 1]) { ctx.beginPath(); ctx.moveTo(cx - s - 16, cy - 16 * q); ctx.lineTo(cx - s + 16, cy + 16 * q); ctx.stroke(); }
    const pul = 1 + 0.28 * Math.sin(Math.PI * 2 * clamp((t - T.pay0 - 0.3) / 1.6, 0, 1.3)) * (t > T.pay0 + 0.3 ? 1 : 0);
    ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.beginPath(); ctx.arc(cx + s, cy, 17 * pul, 0, Math.PI * 2); ctx.stroke(); ctx.restore();
    txt("RHP", cx + 88, cy - 82, 46, RED, pa, U); txt("poles −1", cx - s, cy + 62, 44, BLUE, pa, U); txt("zero +1", cx + s + 12, cy + 62, 44, RED, pa, U);
    // the two transfer functions
    const rows = [[1250, RED, "(1 − s)/(s + 1)²"], [1337, BLUE, "(1 + s)/(s + 1)²"], [1424, BLUE, "= 1/(s + 1)"]];
    rows.forEach(([yy, c, s2], i) => { const ra2 = pa * seg(t, T.pay0 + 0.1 + 0.25 * i, T.pay0 + 0.4 + 0.25 * i); if (i < 2) { ctx.save(); ctx.globalAlpha = ra2; ctx.strokeStyle = c; ctx.lineWidth = 9; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(520, yy); ctx.lineTo(560, yy); ctx.stroke(); ctx.restore(); } txt(s2, i < 2 ? 584 : 584, yy, 54, c, ra2, { ...U, align: "left" }); });
  }
}
// captions
const CAPY = 232;
const CAPS = [
  { l1: "Command +1.", l2: "It goes BACKWARD first.", s1: 92, s2: 66, c1: WHITE, c2: RED, a: [0, 0.001, 2.65, 2.85], hook: true },
  { l1: "Dips to −0.213 at 0.5 s,", l2: "crosses zero at 1.26 s", s1: 70, s2: 64, c1: WHITE, c2: BLUE, a: [3.05, 3.3, 5.6, 5.85] },
  { l1: "A stable system.", l2: "Why does it start backward?", s1: 84, s2: 66, c1: WHITE, c2: RED, a: [6.05, 6.3, 9.55, 9.8] },
  { l1: "RHP zero =", l2: "initial undershoot", s1: 92, s2: 92, c1: RED, c2: WHITE, a: [10.05, 10.3, 11.7, 11.95] },
];
function drawCaps(t) {
  CAPS.forEach((c) => {
    let a = win(t, ...c.a); if (c.hook) a = Math.max(a, seg(t, 12.3, 12.55));
    if (c.hook && t < 0.001) a = 1;
    if (a <= 0.003) return;
    txt(c.l1, 540, CAPY, c.s1, c.c1, a, U); txt(c.l2, 540, CAPY + c.s1 * 0.5 + c.s2 * 0.82, c.s2, c.c2, a, U);
  });
}
function burst(t) {                                                              // flat crimson tint at the start (mirrored at the end of the loop, so t = 0 and t = DUR are identical); no gradient
  const a = t < 0.9 ? 0.2 * (1 - ez(t / 0.9)) : t > DUR - 0.9 ? 0.2 * ez((t - (DUR - 0.9)) / 0.9) : 0; if (a < 0.003) return;
  ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = RED; ctx.fillRect(0, 0, 1080, 1920); ctx.restore();
}
V.run((t) => {
  ctx.fillStyle = BG; ctx.fillRect(0, 0, 1080, 1920); burst(t);
  drawPlot(t); drawLower(t); drawCaps(t);
  txt("@MAE.Academy", 540, 1476, 34, "rgba(246,247,255,.38)", 1, UN);
});
