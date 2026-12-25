// BRIDGE RECTIFIER, GROW C (12 s, no voice). Vp = 12 V, 50 Hz -> 100 Hz ripple, R = 100 Ohm, ideal diodes. Knob C: 100 uF -> 4700 uF (log) over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Waveform = exact steady state (RC-closed form, checked against a time-stepped simulation in build.mjs), scrolling 10 ms per second (12 humps in 12 s: the loop closes).
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", VP = 12, R = 100, W = 2 * Math.PI * 50;
  //XXX-BEGIN
  const steady = (C) => { const k = 2 * Math.PI * 50 * 100 * C, thOff = Math.PI - Math.atan(k); let lo = 0, hi = Math.PI / 2; const f = (ph) => Math.sin(ph) - Math.sin(thOff) * Math.exp(-(Math.PI + ph - thOff) / k); for (let i = 0; i < 50; i++) { const m = (lo + hi) / 2; if (f(m) > 0) hi = m; else lo = m; } return { k, thOff, on: (lo + hi) / 2 }; };
  const vo = (C, th, st) => { const { k, thOff, on } = st || steady(C); const ph = ((th % Math.PI) + Math.PI) % Math.PI; if (ph >= on && ph <= thOff) return 12 * Math.sin(ph); const d = ph > thOff ? ph - thOff : ph + Math.PI - thOff; return 12 * Math.sin(thOff) * Math.exp(-d / k); };
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const cOf = (p) => 100e-6 * Math.pow(47, p), col = (p) => mix(BLUE, RED, clamp(p));
  const fmtC = (C) => (C * 1e6 < 1000 ? (C * 1e6).toFixed(0) : (C * 1e6).toFixed(0).replace(/(\d)(\d{3})$/, "$1,$2")) + " µF";
  const PX0 = 215, PX1 = 975, WIN = 50, ZY = 1330, PYS = 24, SCR = 120 / DUR;                   // ms
  const X = (ms, t0) => PX0 + (PX1 - PX0) * (ms - t0) / WIN, Y = (v) => ZY - PYS * v;
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Bigger capacitor,", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("flatter DC.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  const wire = (pts, c, w, a) => V.glow(pts, c, w, a, 0);
  function circuit(t, p) {
    const W6 = 6;
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(110, 715, 32, 0, 2 * Math.PI); ctx.fill(); ctx.stroke(); ctx.restore();
    V.glow(Array.from({ length: 21 }, (_, i) => [92 + 1.8 * i, 715 - 12 * Math.sin(2 * Math.PI * i / 20)]), BLUE, 5, 1, 0, null);
    wire([[142, 715], [215, 715]], LINE, W6, 1); wire([[390, 650], [700, 650], [700, 676]], LINE, W6, 1); wire([[390, 780], [870, 780]], LINE, W6, 1); wire([[870, 650], [870, 680]], LINE, W6, 1); wire([[700, 650], [870, 650]], LINE, W6, 1);
    wire([[700, 716], [700, 780]], LINE, W6, 1); wire([[870, 740], [870, 780]], LINE, W6, 1);
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; rrect(215, 625, 175, 180, 22); ctx.fill(); ctx.stroke(); ctx.restore();
    const cx = 302, cy = 715, r = 52; ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.fillStyle = LINE; ctx.beginPath(); ctx.moveTo(cx, cy - r); ctx.lineTo(cx + r, cy); ctx.lineTo(cx, cy + r); ctx.lineTo(cx - r, cy); ctx.closePath(); ctx.stroke(); ctx.restore();
    [[0, -1, 1, 1], [1, 0, 1, -1], [0, 1, -1, -1], [-1, 0, -1, 1]].forEach(([dx, dy, ax, ay], i) => { const mx = cx + dx * r / 2 + (dx === 0 ? 0 : 0), my = cy + dy * r / 2; V.dot(cx + dx * r * 0.5 + dy * 0, cy + dy * r * 0.5, 7, LINE, 1); });
    V.glow([[700 - 34, 676], [700 + 34, 676]], BLUE, 9, 1, 12, null); V.glow([[700 - 34, 716], [700 + 34, 716]], BLUE, 9, 1, 12, null);
    const z = [[870, 680]]; for (let i = 0; i < 6; i++) z.push([870 + (i % 2 ? 20 : -20), 680 + 60 * (i + 0.5) / 6]); z.push([870, 740]); V.glow(z, RED, 9, 1, 14, null);
    txt("C", 625, 696, 48, BLUE, 1, U); txt("R", 912, 710, 48, RED, 1, { ...U, align: "left" });
    
  }
  function plot(t, p) {
    const C = cOf(p), st = steady(C), c = col(p), t0 = SCR * t * 1000 / 1000 * 1;           // t0 in ms: 120 ms over 12 s = 10 ms per s
    V.glow([[PX0 - 10, Y(13)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [12, "12 V"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      const a = [], b = [];
      for (let i = 0; i <= 500; i++) { const ms = t0 + WIN * i / 500, th = W * ms / 1000; a.push([X(ms, t0), Y(Math.abs(VP * Math.sin(th)))]); b.push([X(ms, t0), Y(vo(C, th, st))]); }
      V.glow(a, BLUE, 6, 0.55, 0, [14, 12]); V.glow(b, c, 13, 1, 18, null);
    });
    const rip = VP * (1 - Math.sin(st.on));
    V.glow([[80, 972], [130, 972]], BLUE, 8, 0.7, 0, null); txt("|vin|", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[330, 972], [380, 972]], c, 12, 1, 8, null); txt("vout", 395, 972, 46, INK, 1, { ...U, align: "left" });
    txt("ripple " + (rip >= 1 ? rip.toFixed(1) : rip.toFixed(2)) + " V", 975, 972, 46, c, 1, { ...U, align: "right" });
    const w = (PX1 - PX0) / WIN * 10; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("10 ms = one hump", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.25) : seg(t, T.rule1 + 0.05, T.rule1 + 0.4));
  const AA = (t) => seg(t, T.ans, T.ans + 0.25) * (1 - seg(t, T.rule1, T.rule1 + 0.3));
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
    const p = pOf(t), sa = SA(t), aa = AA(t);
    hook(t); circuit(t, p);
    if (sa > 0.003) txt("C = " + fmtC(cOf(p)), 540, 550, 54, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Ripple ≈ Vp / (f · R · C)", 540, 550, 52, RED, aa, U); txt("100 µF: 5.6 V → 4,700 µF: 0.24 V", 540, 872, 50, INK, aa, U); }
    plot(t, p); sweepGlass(t);
  });
})();
