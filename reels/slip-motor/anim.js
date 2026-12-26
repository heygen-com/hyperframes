// INDUCTION MOTOR, SLOW IT DOWN 5 % (12 s, no voice). Per-phase model: 230 V, 50 Hz, 4 poles, R1 0.3, R2' 0.4, X 1.2 Ohm. Knob = speed 1470 -> 1100 rpm over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// T(n) is the closed form from build.mjs (equal to the complex-impedance computation). At 8 s the two points 1470 rpm (49 N m) and 1396.5 rpm (152 N m) are shown: x3.1.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  //XXX-BEGIN
  const torque = (n) => { const s = (1500 - n) / 1500; if (s <= 0) return 0; const r = 0.4 / s; return 3 * 230 * 230 * r / ((2 * Math.PI * 1500 / 60) * ((0.3 + r) * (0.3 + r) + 1.2 * 1.2)); };
  //XXX-END
  const PK = 73.5 / 370;                                                         // 5 % below 1470 rpm
  const pOf = (t) => (t < T.s1 ? seg(t, T.s0, T.s1) : t < T.ans ? 1 - (1 - PK) * ez(seg(t, T.s1, T.ans)) : t < T.ret0 ? PK : t < T.ret1 ? PK * (1 - seg(t, T.ret0, T.ret1)) : 0);
  const nOf = (p) => 1470 - 370 * p, col = (p) => mix(BLUE, RED, clamp(p));
  const TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * PK) / Math.PI;
  const PX0 = 215, PX1 = 975, N0 = 900, N1 = 1500, ZY = 1325, PYS = 0.9;
  const X = (n) => PX0 + (PX1 - PX0) * (n - N0) / (N1 - N0), Y = (v) => ZY - PYS * v;
  const curve = () => { const p = []; for (let i = 0; i <= 300; i++) { const n = N0 + (N1 - 1 - N0) * i / 300; p.push([X(n), Y(torque(n))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Slow it down 5%.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Torque triples.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function motor(t, p, n) {
    const c = col(p), ang = (t * 2 * Math.PI * (n / 1500) * 1.0) % (2 * Math.PI) * 1, cx = 540, cy = 710;
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(cx, cy, 86, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.strokeStyle = c; ctx.lineWidth = 12; ctx.lineCap = "round"; ctx.shadowColor = c; ctx.shadowBlur = 14; ctx.beginPath(); ctx.moveTo(cx - 62 * Math.cos(ang), cy - 62 * Math.sin(ang)); ctx.lineTo(cx + 62 * Math.cos(ang), cy + 62 * Math.sin(ang)); ctx.stroke(); ctx.restore();
    V.dot(cx, cy, 11, LINE, 1);
    txt("load", 150, 710, 46, INK, 1, U); V.glow([[250, 710], [450, 710]], LINE, 6, 0.8, 0, null); V.glow([[630, 710], [866, 710]], LINE, 6, 0.8, 0, null);
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(910, 710, 44, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.beginPath(); for (let i = 0; i <= 24; i++) { const x = 886 + 48 * i / 24, y = 710 - 14 * Math.sin(2 * Math.PI * i / 24); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke(); ctx.restore();   // 3-phase source: circle with a sine (88 px wide symbol)
    txt("3-phase", 910, 622, 44, INK, 1, U);
  }
  function plot(t, p, n, aa) {
    const c = col(p), Tn = torque(n);
    V.glow([[PX0 - 10, Y(340)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [150, "150"], [300, "300"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    [[1000, "1000 rpm"], [1500, "1500"]].forEach(([nn, s]) => txt(s, X(nn), 1367, 46, INK, 1, U));
    clipPlot(() => {
      V.glow(curve(), BLUE, 8, 0.6, 0, null);
      V.glow([[PX0 - 6, Y(torque(1470))], [X(1470), Y(torque(1470))]], "rgba(20,33,61,.4)", 4, 1, 0, [14, 12]);
      V.glow([[X(n), Y(Tn)], [X(n), ZY]], c, 5, 0.6, 0, [10, 10]);
      V.dot(X(1470), Y(torque(1470)), 18, "#fff", 1, 8); V.dot(X(1470), Y(torque(1470)), 12, BLUE, 1, 8);
      V.dot(X(n), Y(Tn), 22, "#fff", 1, 10); V.dot(X(n), Y(Tn), 15, c, 1, 16);
      if (aa > 0.003) V.glow([[X(1470), Y(torque(1470))], [X(n), Y(Tn)]], RED, 6, aa, 8, null);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 8, 0.7, 0, null); txt("torque, N·m", 145, 972, 46, INK, 1, { ...U, align: "left" });
    txt(n.toFixed(0) + " rpm  →  " + Tn.toFixed(0) + " N·m", 975, 972, 46, c, 1, { ...U, align: "right" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872, mx = 140 + 800 * PK;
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
    const p = pOf(t), n = nOf(p), sa = SA(t), aa = AA(t);
    hook(t); motor(t, p, n);
    if (sa > 0.003) txt("speed " + n.toFixed(0) + " rpm  (slip " + (100 * (1500 - n) / 1500).toFixed(1) + " %)", 540, 550, 50, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("−5 % speed: 49 → 152 N·m", 540, 550, 52, RED, aa, U); txt("× 3.1 (slip 2 % → 6.9 %)", 540, 872, 50, INK, aa, U); }
    plot(t, p, n, aa); sweepGlass(t);
  });
})();
