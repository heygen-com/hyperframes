// RLC, ONE RESISTOR (12 s, no voice). Series RLC, unit step in, capacitor voltage out. L = 10 mH, C = 1 uF (wn = 1e4 rad/s), R from 20 ohm (zeta 0.1) to 1000 ohm (zeta 5); critical R = 200 ohm.
// 0-8 s: a knob sweeps R, the live response goes from ringing to creeping; 8 s (last third): the rule and the three curves; 11.2-12 s: back to R = 20 ohm, so the last frame equals the first.
//RLC-BEGIN
(function (R, t) {
  const wn = 1e4, z = R / 200;
  if (t <= 0) return 0;
  if (Math.abs(z - 1) < 1e-4) return 1 - Math.exp(-wn * t) * (1 + wn * t);
  if (z < 1) { const s = Math.sqrt(1 - z * z), wd = wn * s; return 1 - Math.exp(-z * wn * t) * (Math.cos(wd * t) + (z / s) * Math.sin(wd * t)); }
  const s = wn * Math.sqrt(z * z - 1), a = z * wn, p1 = a - s, p2 = a + s;
  return 1 - (p2 * Math.exp(-p1 * t) - p1 * Math.exp(-p2 * t)) / (p2 - p1);
})
//RLC-END
;
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR;
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);          // no fade at the seam: the last frame equals the first
  const U = { upright: true, bold: true };
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  const vc = (R, t) => {
    const wn = 1e4, z = R / 200;
    if (t <= 0) return 0;
    if (Math.abs(z - 1) < 1e-4) return 1 - Math.exp(-wn * t) * (1 + wn * t);
    if (z < 1) { const s = Math.sqrt(1 - z * z), wd = wn * s; return 1 - Math.exp(-z * wn * t) * (Math.cos(wd * t) + (z / s) * Math.sin(wd * t)); }
    const s = wn * Math.sqrt(z * z - 1), a = z * wn, p1 = a - s, p2 = a + s;
    return 1 - (p2 * Math.exp(-p1 * t) - p1 * Math.exp(-p2 * t)) / (p2 - p1);
  };
  // ---- plot geometry (card B)
  const PX0 = 140, PX1 = 940, TM = 5e-3, PY0 = 1335, PYS = 160;
  const X = (t) => PX0 + (PX1 - PX0) * t / TM, Y = (v) => PY0 - PYS * v;
  const curvePts = (R, frac = 1, n = 320) => { const p = []; for (let i = 0; i <= n * frac; i++) { const t = TM * i / n; p.push([X(t), Y(vc(R, t))]); } return p; };
  const colZ = (R) => mix(RED, BLUE, clamp(Math.log(R / 200 * 10) / Math.log(50)));
  // ---- the knob: p(t) in [0, 1], R = 20 * 50^p.  0-8 s up (ease out), hold, 10 s -> 11.7 s back down (ease in-out), hold
  const pOf = (t) => (t < T.sweep ? 1 - Math.pow(1 - t / T.sweep, 1.8) : t < T.ret0 ? 1 : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const Rof = (t) => 20 * Math.pow(50, pOf(t));
  const P200 = Math.log(10) / Math.log(50);
  // ---- hook (stays all reel; at t = 0 it is 8 % big and settles; it swells back at the end so the seam is closed)
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("One resistor.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Ring or not?", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  // ---- circuit (card A, y 520-860)
  const CY0 = 696, CY1 = 790;
  const wire = (pts, col, w, a) => V.glow(pts, col, w, a, 0);
  function circuit(t, hot) {
    const W = 6;
    wire([[130, 711], [130, CY0], [260, CY0]], LINE, W, 1); wire([[400, CY0], [480, CY0]], LINE, W, 1); wire([[660, CY0], [900, CY0], [900, 716]], LINE, W, 1);
    wire([[900, 748], [900, CY1], [130, CY1], [130, 775]], LINE, W, 1);
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(130, 743, 32, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(115, 753); ctx.lineTo(130, 753); ctx.lineTo(130, 733); ctx.lineTo(145, 733); ctx.stroke(); ctx.restore();
    const zz = [[260, CY0]]; for (let i = 0; i < 6; i++) zz.push([260 + 140 * (i + 0.5) / 6, CY0 + (i % 2 ? 22 : -22)]); zz.push([400, CY0]);
    V.glow(zz, RED, 9, 1, 18 + 16 * hot, null);
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.lineCap = "round"; ctx.beginPath(); for (let i = 0; i < 4; i++) ctx.arc(480 + 45 * (i + 0.5), CY0, 22.5, Math.PI, 2 * Math.PI); ctx.stroke(); ctx.restore();
    V.glow([[865, 716], [935, 716]], BLUE, 9, 1, 12, null); V.glow([[865, 748], [935, 748]], BLUE, 9, 1, 12, null);
    txt("R", 330, 624, 52, RED, 1, U); txt("L = 10 mH", 570, 625, 48, INK, 1, U); txt("C = 1 μF", 725, 743, 48, BLUE, 1, U);
  }
  // ---- plot frame (card B, y 880-1440)
  function frame(t) {
    ctx.save(); ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 4; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(PX0, Y(1.85)); ctx.lineTo(PX0, PY0); ctx.lineTo(PX1 + 20, PY0); ctx.stroke();
    ctx.setLineDash([14, 12]); ctx.strokeStyle = "rgba(20,33,61,.45)"; ctx.lineWidth = 3.5; ctx.beginPath(); ctx.moveTo(PX0, Y(1)); ctx.lineTo(PX1 + 20, Y(1)); ctx.stroke(); ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 3.5; for (let k = 0; k <= 5; k++) { ctx.beginPath(); ctx.moveTo(X(k * 1e-3), PY0); ctx.lineTo(X(k * 1e-3), PY0 + 12); ctx.stroke(); } ctx.restore();
    txt("voltage across C", 80, 955, 48, INK, 1, { ...U, align: "left" }); txt("1", 100, Y(1), 48, INK, 1, U);
    for (let k = 0; k <= 5; k++) txt(String(k), X(k * 1e-3), PY0 + 42, 48, INK, 1, U);
    txt("ms", 1000, PY0 + 42, 48, INK, 1, U);
  }
  const TRK = 1.2;                                              // tracer period: divides the loop
  function live(t) {
    const al = t < 7.8 ? 1 : t < 8.1 ? 1 - seg(t, 7.8, 8.1) : t < T.ret0 ? 0 : 1;
    if (al <= 0.003) return;
    const R = Rof(t), col = colZ(R);
    V.glow(curvePts(R), col, 11, al, 20, null);
    const tr = TM * ((t / TRK) % 1); V.dot(X(tr), Y(vc(R, tr)), 17, "#fff", al); V.dot(X(tr), Y(vc(R, tr)), 12, col, al, 14);
  }
  const CURVES = [[20, RED, 8.05, "20 Ω rings"], [200, PURPLE, 8.35, "200 Ω critical"], [1000, BLUE, 8.65, "1 kΩ creeps"]];
  function frozen(t) {
    CURVES.forEach(([R, col, t0, lab], i) => {
      const out = 1 - seg(t, T.ret0, T.ret0 + 0.3);
      let al = t < t0 ? 0 : (i === 0 ? (t < T.ret1 + 0.05 ? 1 : 0) : out);
      if (al <= 0.003) return;
      const fr = clamp((t - t0) / 0.8);
      V.glow(curvePts(R, ez(fr)), col, 11, al, 18, null);
      if (fr >= 1 && t < T.ret0) { const tr = TM * (((t - 0.3) / 1.6) % 1); V.dot(X(tr), Y(vc(R, tr)), 17, "#fff", al); V.dot(X(tr), Y(vc(R, tr)), 12, col, al, 14); }
      const la = seg(t, t0 + 0.35, t0 + 0.65) * out, ly = 982 + 70 * i;
      if (la > 0.003) { V.glow([[560, ly], [610, ly]], col, 11, la, 12, null); txt(lab, 630, ly, 46, INK, la, { ...U, align: "left" }); }
    });
  }
  // ---- card A rows: readout + knob (SA) / rule (AA)
  const SAtop = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AAtop = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const col = colZ(20 * Math.pow(50, p)), kx = 140 + 800 * p, ky = 832;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], col, 12, a, 10, null);
    V.glow([[140 + 800 * P200, ky - 18], [140 + 800 * P200, ky + 18]], PURPLE, 6, a * 0.8, 0, null);          // notch: critical damping
    const d = t - T.t200; if (d >= 0 && d < 0.55) { const f = seg(d, 0, 0.55); ctx.save(); ctx.globalAlpha = a * (1 - f); ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(140 + 800 * P200, ky, 30 + 50 * f, 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, col, a, 12);
  }
  function rowTop(t, R, a) { if (a > 0.003) txt("R = " + Math.round(R) + " Ω", 540, 562, 68, colZ(R), a, U); }
  function rule(t, a) {
    if (a <= 0.003) return;
    txt("Rings only if R < 200 Ω", 540, 562, 64, RED, a, U);
    const y = 842, s = 56, lead = "200 Ω  =  2", w1 = tw(lead, s, U), wr = tw("L/C", s, U), W = w1 + 8 + 38 + wr + 10, x0 = 540 - W / 2;
    txt(lead, x0, y, s, INK, a, { ...U, align: "left", nc: true });
    const rx = x0 + w1 + 6;
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = INK; ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(rx, y + 6); ctx.lineTo(rx + 10, y + 24); ctx.lineTo(rx + 26, y - 36); ctx.lineTo(rx + 34 + wr + 10, y - 36); ctx.stroke(); ctx.restore();
    txt("L/C", rx + 34, y + 2, s, INK, a, { ...U, align: "left", nc: true });
  }
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => {
      ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip();
      const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore();
    });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const R = Rof(t), p = pOf(t);
    const kA = t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25);
    hook(t);
    circuit(t, 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2));
    rowTop(t, R, SAtop(t)); knob(t, p, kA); rule(t, AAtop(t));
    frame(t); frozen(t); live(t);
    sweep(t);
  });
})();
