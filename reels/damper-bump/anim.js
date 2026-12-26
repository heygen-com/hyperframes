// SUSPENSION DAMPER (12 s, no voice). Quarter car m = 250 kg, k = 16 kN/m, 5 cm road step; knob = damper c 400 -> 4000 N s/m (zeta 0.1 -> 1.0). Body response y = x / 5 cm (damper zero included, see build.mjs).
// A tracer dot (period 2.4 s over a 3 s window, 5 laps in 12 s) runs along the response; the car body in card A moves with it.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", WN = 8;
  //XXX-BEGIN
  const yS = (z, t) => { if (Math.abs(z - 1) < 1e-9) return 1 - Math.exp(-8 * t) * (1 - 8 * t); const wd = 8 * Math.sqrt(1 - z * z), a = z * 8; return 1 - Math.exp(-a * t) * (Math.cos(wd * t) - (a / wd) * Math.sin(wd * t)); };
  //XXX-END
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const zOf = (p) => 0.1 + 0.9 * p, col = (p) => mix(BLUE, RED, clamp(p));
  const ovOf = (z) => { let m = 0; for (let n = 0; n <= 800; n++) m = Math.max(m, yS(z, 3 * n / 800)); return Math.max(0, m - 1); };
  const PX0 = 215, PX1 = 975, ZY = 1330, PYS = 150, TS = 3, TCL = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * 1.0) / Math.PI;
  const X = (s) => PX0 + (PX1 - PX0) * s / TS, Y = (v) => ZY - PYS * v;
  const curve = (z, s1) => { const p = []; for (let i = 0; i <= 300; i++) { const s = s1 * i / 300; p.push([X(s), Y(yS(z, s))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same bump.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Turn the damper.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function car(t, p) {
    const z = zOf(p), c = col(p), s = TS * ((t % 2.4) / 2.4), off = -22 * yS(z, s), TOPY = 645 + off, BOTY = 800;
    // road with a step bump (right)
    V.glow([[110, BOTY + 14], [430, BOTY + 14], [430, BOTY - 20], [940, BOTY - 20]], LINE, 7, 1, 0, null);
    const by = BOTY - 20;
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = INK; ctx.lineWidth = 6; rrect(380, TOPY, 360, 46, 20); ctx.fill(); ctx.stroke(); ctx.restore(); txt("body", 770, TOPY + 23, 46, INK, 1, { ...U, align: "left" });
    const sp = [[500, TOPY + 46]]; for (let i = 0; i < 6; i++) sp.push([500 + (i % 2 ? 20 : -20), TOPY + 46 + (by - 14 - TOPY - 62) * (i + 0.5) / 6]); sp.push([500, by - 14]); V.glow(sp, PURPLE, 8, 1, 10, null);
    V.glow([[640, TOPY + 46], [640, TOPY + 46 + (by - TOPY - 46) * 0.45]], c, 9, 1, 12, null); V.glow([[615, TOPY + 46 + (by - TOPY - 46) * 0.45], [665, TOPY + 46 + (by - TOPY - 46) * 0.45]], c, 9, 1, 12, null);
    ctx.save(); ctx.strokeStyle = c; ctx.lineWidth = 8; ctx.shadowColor = c; ctx.shadowBlur = 10; rrect(618, TOPY + 46 + (by - TOPY - 46) * 0.55, 44, by - 14 - (TOPY + 46 + (by - TOPY - 46) * 0.55), 6); ctx.stroke(); ctx.restore();
    V.glow([[640, by - 14], [640, by]], c, 9, 1, 12, null);
    txt("k", 425, 735, 46, PURPLE, 1, U); txt("c", 712, 735, 46, c, 1, U);
  }
  function plot(t, p) {
    const kd = zOf(p), c = col(p);
    V.glow([[PX0 - 10, Y(1.8)], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [1, "5 cm"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[PX0 - 6, Y(1)], [PX1 + 30, Y(1)]], "rgba(20,33,61,.45)", 4, 1, 0, [16, 12]);
      V.glow(curve(0.1, TS), BLUE, 7, 0.38, 0, null);                                               // P only (ghost)
      V.glow(curve(kd, TS), c, 12, 1, 18, null);
      const s = TS * ((t % 2.4) / 2.4), x = X(s), y = Y(yS(kd, s));
      V.glow(curve(kd, s), c, 18, 0.5, 0, null); V.dot(x, y, 20, "#fff", 1, 10); V.dot(x, y, 14, RED, 1, 14);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 10, 0.5, 0, null); txt("softest", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[330, 972], [380, 972]], c, 12, 1, 8, null); txt("now", 395, 972, 46, INK, 1, { ...U, align: "left" });
    txt("overshoot +" + (5 * ovOf(kd)).toFixed(1) + " cm", 975, 972, 46, c, 1, { ...U, align: "right" });
    const w = (PX1 - PX0) / TS * 0.5; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("0.5 s", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872, mx = 140 + 800 * 1.0;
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
    hook(t); car(t, p);
    if (sa > 0.003) txt("damper c = " + Math.round(4000 * zOf(p) / 10) * 10 + " N·s/m", 540, 550, 52, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("Overshoot 3.7 → 0.7 cm", 540, 550, 54, RED, aa, U); txt("settles in 0.5 s, not 3.6 s", 540, 872, 50, INK, aa, U); }
    plot(t, p); sweepGlass(t);
  });
})();
