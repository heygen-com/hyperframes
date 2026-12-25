// PWM LED (12 s, no voice). 5 V, 1 kHz, the LED branch is 5 V or 0 V only. Knob = duty D 10 % -> 90 % over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// The plot scrolls (a quasi-static slow motion of the pulse train: 20 periods in 12 s, so the loop closes); the switch in the circuit follows the pulse at the cursor.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", VIN = 5;
  const dOf = (t) => 0.1 + 0.8 * (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const col = (D) => mix(BLUE, RED, clamp((D - 0.1) / 0.8));
  // ---- plot (card B): 5 periods (100 us) across PX0..PX1, scroll 33.33 us per second = 1.667 periods per second
  const PX0 = 170, PX1 = 970, WINUS = 5, ZY = 1330, PYS = 52, SCR = 5 / DUR;
  const X = (tu, t0) => PX0 + (PX1 - PX0) * (tu - t0) / WINUS, Y = (v) => ZY - PYS * v;
  const vsw = (tu, D) => ((((tu % 1) + 1) % 1) < D ? VIN : 0);
  function pulsePts(t0, D) { const pts = []; for (let k = Math.floor(t0) - 1; k <= Math.floor(t0 + WINUS) + 1; k++) { const a = k, b = a + D; pts.push([X(a + 1e-6, t0), Y(VIN)], [X(b - 1e-6, t0), Y(VIN)], [X(b + 1e-6, t0), Y(0)], [X(a + 1 - 1e-6, t0), Y(0)]); } return pts; }
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 990, PX1 + 40 - PX0 + 6, 380); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Never less than 5 V.", 540, 324, 88, INK, 1, { ...U, scale: p });
    txt("So why is it dim?", 540, 456, 92, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  // ---- circuit (card A): Vin -> switch -> node A -> L -> output node; diode from node A to ground; C and R across the output
  const CY0 = 700, CY1 = 805;
  const wire = (pts, c, w, a) => V.glow(pts, c, w, a, 0);
  function circuit(t, on, D) {
    const W = 6;
    wire([[130, 725], [130, CY0], [255, CY0]], LINE, W, 1); wire([[345, CY0], [470, CY0]], LINE, W, 1); wire([[650, CY0], [850, CY0], [850, 700]], LINE, W, 1); wire([[850, 800], [850, CY1], [130, CY1], [130, 775]], LINE, W, 1);
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(130, 750, 30, 0, 2 * Math.PI); ctx.fill(); ctx.stroke(); ctx.restore();
    txt("+", 130, 738, 40, INK, 1, { ...U, noRec: true }); txt("−", 130, 766, 40, INK, 1, { ...U, noRec: true });
    ctx.save(); ctx.lineWidth = 7; ctx.lineCap = "round"; ctx.strokeStyle = on ? BLUE : "rgba(20,33,61,.55)"; ctx.shadowColor = on ? BLUE : "transparent"; ctx.shadowBlur = on ? 14 : 0;
    ctx.beginPath(); ctx.moveTo(255, CY0); ctx.lineTo(on ? 345 : 335, on ? CY0 : CY0 - 38); ctx.stroke(); ctx.restore(); V.dot(255, CY0, 9, LINE, 1); V.dot(345, CY0, 9, LINE, 1);
    const z = [[470, CY0]]; for (let i = 0; i < 6; i++) z.push([470 + 180 * (i + 0.5) / 6, CY0 + (i % 2 ? 20 : -20)]); z.push([650, CY0]); V.glow(z, PURPLE, 9, 1, 12, null);
    // LED: triangle pointing down + bar; light halo grows with the AVERAGE (D)
    ctx.save(); const g = ctx.createRadialGradient(850, 750, 0, 850, 750, 105); g.addColorStop(0, "rgba(255,190,40," + (0.9 * D) + ")"); g.addColorStop(1, "rgba(255,190,40,0)"); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(850, 750, 105, 0, 2 * Math.PI); ctx.fill(); ctx.restore();
    ctx.save(); ctx.fillStyle = "rgba(255," + Math.round(255 - 70 * D) + "," + Math.round(255 - 215 * D) + ",1)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.beginPath(); ctx.moveTo(850, 800); ctx.lineTo(820, 735); ctx.lineTo(880, 735); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.beginPath(); ctx.moveTo(815, 800); ctx.lineTo(885, 800); ctx.stroke(); ctx.restore();
    wire([[850, 700], [850, 735]], LINE, W, 1);
    txt("S", 300, 634, 48, INK, 1, U); txt("R", 560, 634, 48, PURPLE, 1, U); txt("LED", 785, 760, 46, INK, 1, { ...U, align: "right" }); txt("5 V", 130, 634, 48, INK, 1, U);
  }
  function plot(t, D) {
    const t0 = SCR * t, c = col(D), lvl = D * VIN;
    // axis: V labels
    V.glow([[PX0 - 10, Y(VIN) - 8], [PX0 - 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null); V.glow([[PX0 - 10, ZY], [PX1 + 10, ZY]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[0, "0"], [5, "5 V"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v) + (v === 0 ? -2 : 0), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow(pulsePts(t0, D), BLUE, 9, 1, 14, null);
      V.glow([[PX0, Y(lvl)], [PX1 + 30, Y(lvl)]], RED, 11, 1, 18, null);
    });
    // scale bar: one period
    const w = (PX1 - PX0) / WINUS * 1;
    V.glow([[PX0, 1395], [PX0 + w, 1395]], INK, 7, 1, 0, null); V.glow([[PX0, 1383], [PX0, 1407]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1383], [PX0 + w, 1407]], INK, 5, 1, 0, null);
    txt("1 ms = 1 period", PX0 + w + 24, 1395, 46, INK, 1, { ...U, align: "left" });
    V.glow([[80, 962], [130, 962]], BLUE, 10, 1, 8, null); txt("LED supply", 145, 962, 46, INK, 1, { ...U, align: "left" });
    V.glow([[470, 962], [520, 962]], RED, 10, 1, 8, null); txt("average seen", 535, 962, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.25) : seg(t, T.rule1 + 0.05, T.rule1 + 0.4));
  const AA = (t) => seg(t, T.ans, T.ans + 0.25) * (1 - seg(t, T.rule1, T.rule1 + 0.3));
  function knob(t, D, a) {
    if (a <= 0.003) return;
    const p = (D - 0.1) / 0.8, c = col(D), kx = 140 + 800 * p, ky = 855;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null); V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const D = dOf(t), sa = SA(t), aa = AA(t), tcur = SCR * t + WINUS * 0.5;           // the switch follows the pulse at the middle of the window
    hook(t); circuit(t, vsw(tcur, D) > 0, D);
    if (sa > 0.003) txt("duty D = " + Math.round(D * 100) + " %   average " + (D * VIN).toFixed(1) + " V", 540, 554, 52, col(D), sa, U);
    knob(t, D, sa);
    if (aa > 0.003) { txt("Only 5 V or 0 V. Never between.", 540, 554, 52, RED, aa, U); txt("The eye sees the average: D × 5 V", 540, 855, 50, INK, aa, U); }
    plot(t, D); sweepGlass(t);
  });
})();
