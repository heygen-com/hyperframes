// ADD ONE ZERO, SAME POLES (12 s, no voice). T(s) = 16 (1 + s/z) / (s + 4)^2. Knob = zero position z: 10 -> 1 (z = 10^(1-p)) over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Card A is the s-plane: double pole at -4 (fixed), the zero moves. Card B: unit step response (static curve) with a tracer dot of period 2.4 s.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  //XXX-BEGIN
  const yStep = (z, t) => 1 - (1 + 4 * t) * Math.exp(-4 * t) + (16 * t / z) * Math.exp(-4 * t);
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const zOf = (p) => Math.pow(10, 1 - p), col = (p) => mix(BLUE, RED, clamp(p));
  const ovOf = (z) => { let m = 0; for (let n = 0; n <= 600; n++) m = Math.max(m, yStep(z, 3 * n / 600)); return Math.max(0, m - 1); };
  const PX0 = 215, PX1 = 975, ZY = 1330, PYS = 150, TS = 3, PM = Math.log10(10 / 4), TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * PM) / Math.PI;
  const X = (s) => PX0 + (PX1 - PX0) * s / TS, Y = (v) => ZY - PYS * v;
  const curve = (z, s1) => { const p = []; for (let i = 0; i <= 300; i++) { const s = s1 * i / 300; p.push([X(s), Y(yStep(z, s))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same poles.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Why did it overshoot?", 540, 456, 78, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  const SX0 = 150, SX1 = 930, SMIN = -12, SMAX = 1, SY = 740, SXp = (s) => SX0 + (SX1 - SX0) * (s - SMIN) / (SMAX - SMIN);
  function splane(t, p) {
    const z = zOf(p), c = col(p), hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2);
    V.glow([[SX0 - 20, SY], [SX1 + 20, SY]], LINE, 5, 0.8, 0, null); V.glow([[SXp(0), SY - 62], [SXp(0), SY + 62]], LINE, 5, 0.8, 0, null);
    txt("σ", SX1 + 10, SY - 38, 46, INK, 1, { ...U, align: "right" });
    for (const dx of [-7, 7]) { const x = SXp(-4) + dx, y = SY - dx * 0.0; V.glow([[x - 15, SY - 15], [x + 15, SY + 15]], INK, 8, 1, 0, null); V.glow([[x - 15, SY + 15], [x + 15, SY - 15]], INK, 8, 1, 0, null); }
    ctx.save(); const x = SXp(-z); ctx.shadowColor = c; ctx.shadowBlur = 14 + 14 * hot; ctx.strokeStyle = c; ctx.lineWidth = 9; ctx.fillStyle = "rgba(255,255,255,.95)"; ctx.beginPath(); ctx.arc(x, SY, 20, 0, 2 * Math.PI); ctx.fill(); ctx.stroke(); ctx.restore();
    txt("poles", SXp(-4), SY + 54, 46, INK, 1, U); txt("zero", x, SY - 56, 46, c, 1, U);
  }
  function plot(t, p) {
    const kd = zOf(p), c = col(p);
    V.glow([[PX0 - 10, Y(1.8)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [1, "1"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[PX0 - 6, Y(1)], [PX1 + 30, Y(1)]], "rgba(20,33,61,.45)", 4, 1, 0, [16, 12]);
      V.glow(curve(1e9, TS), BLUE, 7, 0.38, 0, null);                                               // P only (ghost)
      V.glow(curve(kd, TS), c, 12, 1, 18, null);
      const s = TS * ((t % 2.4) / 2.4), x = X(s), y = Y(yStep(kd, s));
      V.glow(curve(kd, s), c, 18, 0.5, 0, null); V.dot(x, y, 20, "#fff", 1, 10); V.dot(x, y, 14, RED, 1, 14);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 10, 0.5, 0, null); txt("no zero", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[330, 972], [380, 972]], c, 12, 1, 8, null); txt("zero added", 395, 972, 46, INK, 1, { ...U, align: "left" });
    txt("overshoot " + (100 * ovOf(kd)).toFixed(0) + " %", 975, 972, 46, c, 1, { ...U, align: "right" });
    const w = (PX1 - PX0) / TS * 0.5; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("0.5 s", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.25) : seg(t, T.rule1 + 0.05, T.rule1 + 0.4));
  const AA = (t) => seg(t, T.ans, T.ans + 0.25) * (1 - seg(t, T.rule1, T.rule1 + 0.3));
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
    const p = pOf(t), sa = SA(t), aa = AA(t);
    hook(t); splane(t, p);
    if (sa > 0.003) txt("zero at s = −" + zOf(p).toFixed(1), 540, 550, 52, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Zero left of −4: no overshoot", 540, 550, 52, RED, aa, U); txt("Zero right of −4: overshoot", 540, 872, 50, INK, aa, U); }
    plot(t, p); sweepGlass(t);
  });
})();
