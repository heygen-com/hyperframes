// STRAIN GAUGE BRIDGE (12 s, no voice). Quarter bridge, R = 350 Ohm, Vex = 5 V, gauge Rg = R (1 + x). Knob = x = dR/R, 0 -> 0.2 % over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Card B: two meters. Top: the gauge-node voltage on a 0-5 V scale (moves by 2.5 mV: invisible). Bottom: the bridge output on a +-5 mV scale (moves to 2.5 mV: half scale).
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", VEX = 5;
  //XXX-BEGIN
  const vb = (x) => 5 * (1 + x) / (2 + x), vout = (x) => 5 * x / (4 + 2 * x);
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const xOf = (p) => 0.002 * p, col = (p) => mix(BLUE, RED, clamp(p));
  const MX0 = 215, MX1 = 975;
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("0.2% change.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Can you see it?", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function zig(x0, y0, x1, y1, amp, n, c, w, glow) {
    const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L, nx = -uy, ny = ux, pts = [[x0, y0], [x0 + dx * 0.15, y0 + dy * 0.15]];
    for (let i = 0; i < n; i++) { const f = 0.15 + 0.7 * (i + 0.5) / n, s = i % 2 ? amp : -amp; pts.push([x0 + dx * f + nx * s, y0 + dy * f + ny * s]); } pts.push([x0 + dx * 0.85, y0 + dy * 0.85], [x1, y1]); V.glow(pts, c, w, 1, glow, null);
  }
  function bridge(t, x, p) {                                                                     // two dividers side by side: A = 5 V * R / 2R = 2.5 V, B = 5 V * Rg / (R + Rg); output = B - A
    const c = col(p), hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2), Y0 = 630, YM = 718, Y1 = 806, XL = 300, XR = 700;
    V.glow([[180, Y0], [760, Y0]], LINE, 6, 1, 0, null); V.glow([[180, Y1], [760, Y1]], LINE, 6, 1, 0, null);
    zig(XL, Y0, XL, YM, 16, 3, LINE, 6, 0); zig(XL, YM, XL, Y1, 16, 3, LINE, 6, 0); zig(XR, Y0, XR, YM, 16, 3, LINE, 6, 0); zig(XR, YM, XR, Y1, 18, 3, c, 9, 10 + 14 * hot);
    V.glow([[415, YM], [595, YM]], "rgba(20,33,61,.45)", 4, 1, 0, [14, 10]);
    [[XL, Y0], [XR, Y0], [XL, Y1], [XR, Y1], [XL, YM], [XR, YM]].forEach(([px, py]) => V.dot(px, py, 10, LINE, 1));
    txt("5 V", 110, Y0, 46, INK, 1, U); txt("0 V", 110, Y1, 46, INK, 1, U);
    txt("R", 250, 674, 46, INK, 1, { ...U, align: "right" }); txt("R", 250, 762, 46, INK, 1, { ...U, align: "right" });
    txt("R", 752, 674, 46, INK, 1, { ...U, align: "left" }); txt("Rg", 752, 762, 46, c, 1, { ...U, align: "left" });
    txt("A", 368, YM, 46, INK, 1, U); txt("B", 640, YM, 46, INK, 1, U);
  }
  function meters(t, x, p, aa) {
    const c = col(p), v = vb(x), vo = vout(x) * 1000;
    // meter 1: node B on 0..5 V
    txt("gauge node B", 80, 990, 46, INK, 1, { ...U, align: "left" }); txt(v.toFixed(4) + " V", 975, 990, 46, c, 1, { ...U, align: "right" });
    ctx.save(); ctx.fillStyle = "rgba(20,33,61,.10)"; rrect(MX0, 1030, MX1 - MX0, 56, 14); ctx.fill(); ctx.restore();
    const x1 = MX0 + (MX1 - MX0) * v / 5; ctx.save(); ctx.fillStyle = "rgba(0,136,255,.28)"; rrect(MX0, 1030, x1 - MX0, 56, 14); ctx.fill(); ctx.restore(); V.glow([[x1, 1024], [x1, 1092]], c, 8, 1, 10, null);
    txt("0", MX0, 1126, 46, INK, 1, U); txt("5 V", MX1 - 20, 1126, 46, INK, 1, { ...U, align: "right" });
    // meter 2: bridge output on -5..+5 mV
    txt("bridge output B − A", 80, 1220, 46, INK, 1, { ...U, align: "left" }); txt((vo >= 10 ? vo.toFixed(1) : vo.toFixed(2)) + " mV", 975, 1220, 46, c, 1, { ...U, align: "right" });
    ctx.save(); ctx.fillStyle = "rgba(20,33,61,.10)"; rrect(MX0, 1260, MX1 - MX0, 56, 14); ctx.fill(); ctx.restore();
    const mid = (MX0 + MX1) / 2, x2 = mid + (MX1 - MX0) / 2 * vo / 5; ctx.save(); ctx.fillStyle = "rgba(255,0,68,.28)"; rrect(Math.min(mid, x2), 1260, Math.abs(x2 - mid) + 1, 56, 14); ctx.fill(); ctx.restore(); V.glow([[x2, 1254], [x2, 1322]], c, 8, 1, 10, null); V.glow([[mid, 1250], [mid, 1326]], "rgba(20,33,61,.5)", 4, 1, 0, null);
    txt("−5 mV", MX0 + 50, 1366, 46, INK, 1, U); txt("0", mid, 1366, 46, INK, 1, U); txt("+5 mV", MX1 - 50, 1366, 46, INK, 1, U);
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null); V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), x = xOf(p), sa = SA(t), aa = AA(t);
    hook(t); bridge(t, x, p);
    if (sa > 0.003) txt("gauge ΔR/R = " + (100 * x).toFixed(2) + " %", 540, 550, 54, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Subtract a reference: 2.5 mV", 540, 550, 52, RED, aa, U); txt("0.2 % × 5 V ÷ 4 = 2.5 mV", 540, 872, 50, INK, aa, U); }
    meters(t, x, p, aa); sweepGlass(t);
  });
})();
