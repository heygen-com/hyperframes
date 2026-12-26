// CONVOLUTION, WIDER KERNEL (12 s, no voice). Pulse on [0,1], box kernel of width w and area 1. Knob w = 0.2 * 15^p over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// y(t) = (clamp(t,0,1) - clamp(t-w,0,1)) / w (verified against numerical convolution in build.mjs). A kernel bracket scans along the time axis with period 2.4 s (5 laps in 12 s); the output is traced up to it.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  //XXX-BEGIN
  const cl = (v) => Math.min(1, Math.max(0, v)); const yC = (w, t) => (cl(t) - cl(t - w)) / w;
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const wOf = (p) => 0.2 * Math.pow(15, p), col = (p) => mix(BLUE, RED, clamp(p));
  const PX0 = 215, PX1 = 975, T0 = -0.5, T1 = 4.5, ZY = 1330, PYS = 230, PM = Math.log(5) / Math.log(15), TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * PM) / Math.PI;
  const X = (tm) => PX0 + (PX1 - PX0) * (tm - T0) / (T1 - T0), Y = (v) => ZY - PYS * v;
  const outCurve = (w, tEnd) => { const p = []; for (let i = 0; i <= 400; i++) { const tm = T0 + (Math.min(T1, tEnd) - T0) * i / 400; p.push([X(tm), Y(yC(w, tm))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same pulse.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Wider kernel.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function blocks(t, p, w) {
    const c = col(p), hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2);
    const bx = (cx, cy, ww, hh, s, cc, h2) => { ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = cc; ctx.lineWidth = 5 + 3 * h2; ctx.shadowColor = cc; ctx.shadowBlur = 12 + 18 * h2; rrect(cx - ww / 2, cy - hh / 2, ww, hh, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore(); txt(s, cx, cy + 2, 46, cc, 1, U); };
    const arr = (x0, x1, y = 700) => { V.glow([[x0, y], [x1, y]], LINE, 6, 1, 0, null); V.glow([[x1 - 12, y - 10], [x1, y], [x1 - 12, y + 10]], LINE, 6, 1, 0, null); };
    bx(190, 700, 250, 96, "pulse", BLUE, 0); arr(325, 385); bx(540, 700, 240, 96, "kernel", c, hot); arr(675, 735); bx(880, 700, 250, 96, "output", RED, 0);
  }
  function plot(t, p, w) {
    const c = col(p), lap = (t % 2.4) / 2.4, tc = T0 + (T1 - T0 + w) * lap;                    // the kernel bracket's right end scans from -0.5 to 4.5 + w
    V.glow([[PX0 - 10, Y(1.3)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [1, "1"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[X(0), Y(0)], [X(0), Y(1)], [X(1), Y(1)], [X(1), Y(0)]], BLUE, 7, 0.6, 0, null);                // the pulse (ghost)
      V.glow(outCurve(w, T1), c, 9, 0.35, 0, null);                                              // full output (ghost)
      V.glow(outCurve(w, tc), c, 13, 1, 18, null);                                               // traced so far
      const yy = Math.max(0, yC(w, Math.min(tc, T1))); V.dot(X(Math.min(tc, T1)), Y(yy), 20, "#fff", 1, 10); V.dot(X(Math.min(tc, T1)), Y(yy), 14, RED, 1, 14);
      // kernel bracket under the axis
      const k0 = X(tc - w), k1 = X(tc), kx0 = Math.max(k0, X(T0)), kx1 = Math.min(k1, X(T1));                    // the bar stays inside the axis (-0.5 .. 4.5)
      if (kx1 > kx0 + 1) { V.glow([[kx0, 1352], [kx1, 1352]], PURPLE, 12, 1, 10, null); if (k0 >= X(T0)) V.glow([[k0, 1340], [k0, 1364]], PURPLE, 6, 1, 0, null); if (k1 <= X(T1)) V.glow([[k1, 1340], [k1, 1364]], PURPLE, 6, 1, 0, null); }
    });
    V.glow([[80, 972], [130, 972]], BLUE, 8, 0.7, 0, null); txt("pulse", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[292, 972], [342, 972]], PURPLE, 12, 1, 0, null); txt("kernel", 357, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[535, 972], [585, 972]], c, 12, 1, 8, null); txt("output width " + (1 + w).toFixed(1), 600, 972, 46, c, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872, mx = 140 + 800 * PM;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null);
    V.glow([[mx, ky - 18], [mx, ky + 18]], PURPLE, 6, a * 0.8, 0, null);
    const d = t - TCL; if (d >= 0 && d < 0.55) { const f = seg(d, 0, 0.55); ctx.save(); ctx.globalAlpha = a * (1 - f); ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(mx, ky, 30 + 50 * f, 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), w = wOf(p), sa = SA(t), aa = AA(t);
    hook(t); blocks(t, p, w);
    if (sa > 0.003) txt("kernel width w = " + w.toFixed(2), 540, 550, 54, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Output width = 1 + w", 540, 550, 54, RED, aa, U); txt("Same area, lower and wider", 540, 872, 50, INK, aa, U); }
    plot(t, p, w); sweepGlass(t);
  });
})();
