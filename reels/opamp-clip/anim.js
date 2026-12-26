// OP-AMP, GAIN UNTIL THE RAILS STOP IT (12 s, no voice). Non-inverting amp, Rg = 1 kOhm, Rf = (G - 1) kOhm, input 2 V peak, rails +-10 V. Knob = G: 2 -> 10 over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// The plot scrolls 1 ms per 1.2 s (10 periods of 1 kHz in 12 s, so the loop closes).
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", VP = 2, VR = 10;
  const gOf = (t) => 2 + 8 * (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * 0.375) / Math.PI;                  // the instant the gain passes 5
  const col = (g) => mix(BLUE, RED, clamp((g - 2) / 8));
  const PX0 = 215, PX1 = 975, WIN = 2, ZY = 1195, PYS = 12, SCR = 10 / DUR;           // 2 ms across 800 px, scroll 10 ms in 12 s
  const X = (tm, t0) => PX0 + (PX1 - PX0) * (tm - t0) / WIN, Y = (v) => ZY - PYS * v;
  const vin = (tm) => VP * Math.sin(2 * Math.PI * tm), vout = (tm, g) => Math.max(-VR, Math.min(VR, g * vin(tm)));
  const wave = (fn, t0) => { const p = []; for (let i = 0; i <= 400; i++) { const tm = t0 + WIN * i / 400; p.push([X(tm, t0), Y(fn(tm))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1010, PX1 + 40 - PX0 + 6, 350); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Gain up… until", 540, 324, 96, INK, 1, { ...U, scale: p });
    txt("the rails stop it.", 540, 456, 96, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p, });
    ctx.restore();
  }
  const wire = (pts, c, w, a) => V.glow(pts, c, w, a, 0);
  function zig(x0, y0, x1, y1, amp, n, c, glow) {                                       // zigzag resistor from (x0,y0) to (x1,y1)
    const dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy), ux = dx / L, uy = dy / L, nx = -uy, ny = ux, pts = [[x0, y0]];
    for (let i = 0; i < n; i++) { const f = (i + 0.5) / n, s = i % 2 ? amp : -amp; pts.push([x0 + dx * (0.1 + 0.8 * f) + nx * s, y0 + dy * (0.1 + 0.8 * f) + ny * s]); } pts.push([x1, y1]); V.glow(pts, c, 9, 1, glow, null);
  }
  function circuit(t, g) {
    const W = 6, Rf = (g - 1), XL = 370, XR = 590, CYo = 665, YP = 628, YM = 702, NX = 310, FY = 762, FX = 650;      // textbook non-inverting stage: "+" on top fed straight by "in", "-" below; no wire crosses another
    wire([[150, YP], [XL, YP]], LINE, W, 1);                                                  // in -> "+"
    wire([[XL, YM], [NX, YM], [NX, FY]], LINE, W, 1);                                         // "-" -> node J
    wire([[NX, FY], [275, FY]], LINE, W, 1); wire([[175, FY], [150, FY], [150, FY + 14]], LINE, W, 1);         // J -> Rg -> ground
    [[36, FY + 14], [24, FY + 25], [12, FY + 36]].forEach(([w, y]) => wire([[150 - w / 2, y], [150 + w / 2, y]], LINE, 6, 1));
    wire([[NX, FY], [FX, FY], [FX, 745]], LINE, W, 1); wire([[FX, 690], [FX, CYo]], LINE, W, 1);   // J -> Rf -> output node
    wire([[XR, CYo], [800, CYo]], LINE, W, 1);
    wire([[450, 622], [450, 604]], LINE, W, 1); wire([[438, 604], [462, 604]], LINE, W, 1);   // +10 V supply stub
    wire([[450, 708], [450, 726]], LINE, W, 1); wire([[438, 726], [462, 726]], LINE, W, 1);   // -10 V supply stub
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(XL, 590); ctx.lineTo(XL, 740); ctx.lineTo(XR, CYo); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
    txt("+", XL + 30, YP, 44, INK, 1, { ...U, noRec: true }); txt("−", XL + 30, YM, 44, INK, 1, { ...U, noRec: true });
    zig(275, FY, 175, FY, 12, 5, PURPLE, 10);
    zig(FX, 690, FX, 745, 12, 5, RED, 14 + 10 * (0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2)));
    V.dot(NX, FY, 10, LINE, 1); V.dot(FX, CYo, 10, LINE, 1);
    txt("out", 872, CYo, 48, INK, 1, U); txt("in", 100, YP, 48, INK, 1, U);
    txt("Rf = " + Rf.toFixed(1) + " kΩ", 700, 738, 46, RED, 1, { ...U, align: "left" }); txt("Rg = 1 kΩ", 166, 700, 44, PURPLE, 1, U);
  }
  function plot(t, g) {
    const t0 = SCR * t, c = col(g);
    V.glow([[PX0 - 10, Y(13)], [PX0 - 10, Y(-13)]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[10, "+10 V"], [0, "0"], [-10, "−10 V"]].forEach(([v, s]) => txt(s, PX0 - 26, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      ctx.save(); V.glow([[PX0 - 6, Y(0)], [PX1 + 30, Y(0)]], "rgba(20,33,61,.3)", 3, 1, 0, null); ctx.restore();
      V.glow([[PX0 - 6, Y(VR)], [PX1 + 30, Y(VR)]], RED, 5, 0.9, 8, [18, 12]); V.glow([[PX0 - 6, Y(-VR)], [PX1 + 30, Y(-VR)]], RED, 5, 0.9, 8, [18, 12]);
      V.glow(wave(vin, t0), BLUE, 8, 1, 12, null); V.glow(wave((tm) => vout(tm, g), t0), c === BLUE ? RED : mix(BLUE, RED, clamp((g - 2) / 8)), 11, 1, 18, null);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 10, 1, 8, null); txt("input 2 V peak", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[560, 972], [610, 972]], RED, 10, 1, 8, null); txt("output", 625, 972, 46, INK, 1, { ...U, align: "left" });
    const w = (PX1 - PX0) / WIN; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("1 period (1 ms)", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, g, a) {
    if (a <= 0.003) return;
    const p = (g - 2) / 8, c = col(g), kx = 140 + 800 * p, ky = 872;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null);
    V.glow([[140 + 800 * 0.375, ky - 18], [140 + 800 * 0.375, ky + 18]], PURPLE, 6, a * 0.8, 0, null);          // gain 5: 5 x 2 V = 10 V, the rail
    const d = t - TCL; if (d >= 0 && d < 0.55) { const f = seg(d, 0, 0.55); ctx.save(); ctx.globalAlpha = a * (1 - f); ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(140 + 800 * 0.375, ky, 30 + 12 * f, 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const g = gOf(t), sa = SA(t), aa = AA(t);
    sweepGlass(t);                                                                   // the sheen is drawn first: it never washes out a label
    hook(t); circuit(t, g);
    if (sa > 0.003) txt("gain = 1 + Rf / Rg = " + g.toFixed(1), 540, 544, 46, col(g), sa, U);
    knob(t, g, sa);
    if (aa > 0.003) { txt("The output cannot pass ±10 V", 540, 544, 46, RED, aa, U); txt("2 V × gain > 10 V → flat tops", 540, 872, 50, INK, aa, U); }
    plot(t, g);
  });
})();
