// PID, ADD ONE LETTER (12 s, no voice). Plant 1/(s(s+1)), Kp = 16, D on the measurement. Knob = Kd 0 -> 7 (zeta = (1+Kd)/8, 1 at the end) over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Plot: unit step response over 0-5 s (static curve, redrawn each frame); a tracer dot runs along it with period 2.4 s (5 laps in 12 s, so the loop closes).
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", WN = 4;
  //XXX-BEGIN
  const yStep = (kd, t) => { const z = (1 + kd) / 8, a = z * 4; if (Math.abs(z - 1) < 1e-9) return 1 - Math.exp(-a * t) * (1 + a * t); if (z < 1) { const wd = 4 * Math.sqrt(1 - z * z); return 1 - Math.exp(-a * t) * (Math.cos(wd * t) + (a / wd) * Math.sin(wd * t)); } const r = 4 * Math.sqrt(z * z - 1), s1 = -a + r, s2 = -a - r; return 1 - (s2 * Math.exp(s1 * t) - s1 * Math.exp(s2 * t)) / (s2 - s1); };
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const kdOf = (p) => 7 * p, col = (p) => mix(BLUE, RED, clamp(p));
  const ovOf = (kd) => { let m = 0; for (let n = 0; n <= 400; n++) m = Math.max(m, yStep(kd, 5 * n / 400)); return Math.max(0, m - 1); };
  const PX0 = 215, PX1 = 975, ZY = 1330, PYS = 185, TS = 5, TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * 0.97) / Math.PI;
  const X = (s) => PX0 + (PX1 - PX0) * s / TS, Y = (v) => ZY - PYS * v;
  const curve = (kd, s1) => { const p = []; for (let i = 0; i <= 300; i++) { const s = s1 * i / 300; p.push([X(s), Y(yStep(kd, s))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Add one letter.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Overshoot gone.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function box(cx, cy, w, h, s, c, a, hot) {
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = c; ctx.lineWidth = 5 + 3 * hot; ctx.shadowColor = c; ctx.shadowBlur = 12 + 18 * hot; rrect(cx - w / 2, cy - h / 2, w, h, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    txt(s, cx, cy + 2, 46, c === BLUE ? "#0066CC" : c === RED ? "#E00038" : INK, a, U);
  }
  function blocks(t, p) {                                                                       // u = Kp (r - y) - Kd dy/dt = Kp r - (Kp + Kd s) y : D acts on the MEASUREMENT y, in the feedback path
    const hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2), c = col(p), R1 = 655, R2 = 775;
    const head = (x, y, dx, dy) => V.glow([[x - 12 * dx - 10 * dy, y - 12 * dy + 10 * dx], [x, y], [x - 12 * dx + 10 * dy, y - 12 * dy - 10 * dx]], LINE, 6, 1, 0, null);
    const arr = (x0, y0, x1, y1) => { V.glow([[x0, y0], [x1, y1]], LINE, 6, 1, 0, null); head(x1, y1, Math.sign(x1 - x0), Math.sign(y1 - y0)); };
    arr(122, R1, 180, R1); arr(310, R1, 372, R1); arr(436, R1, 520, R1); V.glow([[760, R1], [885, R1]], LINE, 6, 1, 0, null); head(885, R1, 1, 0);
    V.dot(820, R1, 11, LINE, 1);
    V.glow([[820, R1], [820, R2], [676, R2]], LINE, 6, 1, 0, null); head(676, R2, -1, 0);               // y -> D (feedback) ...
    V.glow([[450, R2], [404, R2], [404, R1 + 40]], LINE, 6, 1, 0, null); head(404, R1 + 32, 0, -1);    // ... -> subtract at the sum
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(404, R1, 32, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(386, R1 - 10); ctx.lineTo(404, R1 - 10); ctx.moveTo(395, R1 - 19); ctx.lineTo(395, R1 - 1); ctx.moveTo(386, R1 + 12); ctx.lineTo(404, R1 + 12); ctx.stroke(); ctx.restore();   // "+" (r) and "-" (feedback)
    box(245, R1, 130, 96, "P", BLUE, 1, hot); box(640, R1, 240, 96, "plant", INK, 1, 0);
    box(560, R2, 220, 94, p > 0.002 ? "P + D" : "P", p > 0.002 ? c : BLUE, 1, p > 0.002 ? hot : 0);
    txt("r", 70, R1, 48, INK, 1, U); txt("y", 945, R1, 48, INK, 1, U);
  }
  function plot(t, p) {
    const kd = kdOf(p), c = col(p);
    V.glow([[PX0 - 10, Y(1.72)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [1, "1"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[PX0 - 6, Y(1)], [PX1 + 30, Y(1)]], "rgba(20,33,61,.45)", 4, 1, 0, [16, 12]);
      V.glow(curve(0, TS), BLUE, 7, 0.38, 0, null);                                               // P only (ghost)
      V.glow(curve(kd, TS), c, 12, 1, 18, null);
      const s = TS * ((t % 2.4) / 2.4), x = X(s), y = Y(yStep(kd, s));
      V.glow(curve(kd, s), c, 18, 0.5, 0, null); V.dot(x, y, 20, "#fff", 1, 10); V.dot(x, y, 14, RED, 1, 14);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 10, 0.5, 0, null); txt("P only", 154, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[400, 972], [450, 972]], c, 12, 1, 8, null); txt("P + D", 465, 972, 46, INK, 1, { ...U, align: "left" });
    txt("overshoot " + (100 * ovOf(kd)).toFixed(0) + " %", 975, 972, 46, c, 1, { ...U, align: "right" });
    const w = (PX1 - PX0) / TS; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("1 s", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872, mx = 140 + 800;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null);
    V.glow([[mx, ky - 18], [mx, ky + 18]], PURPLE, 6, a * 0.8, 0, null);
    const d = t - TCL; if (d >= 0 && d < 0.55) { const f = seg(d, 0, 0.55); ctx.save(); ctx.globalAlpha = a * (1 - f); ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(mx, ky, 30 + 12 * f, 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), sa = SA(t), aa = AA(t);
    hook(t); blocks(t, p);
    if (sa > 0.003) txt("derivative gain Kd = " + kdOf(p).toFixed(1), 540, 550, 52, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Kd = 7: damping ζ = 1", 540, 550, 52, RED, aa, U); txt("ζ = (1 + Kd) / 8 → no overshoot", 540, 872, 50, INK, aa, U); }
    plot(t, p); sweepGlass(t);
  });
})();
