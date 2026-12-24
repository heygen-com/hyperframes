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
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1476, handleAlpha: 0.85, handleSize: 40, sheen: [T.ans, T.back] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR;
  let KT = 1;
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a * KT, o);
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
  const PX0 = 140, PX1 = 1000, TM = 5e-3, VMAX = 1.8, PY0 = 1305, PYS = 215;
  const X = (t) => PX0 + (PX1 - PX0) * t / TM, Y = (v) => PY0 - PYS * v;
  const curvePts = (R, frac = 1, n = 320) => { const p = []; for (let i = 0; i <= n * frac; i++) { const t = TM * i / n; p.push([X(t), Y(vc(R, t))]); } return p; };
  const colZ = (R) => mix(RED, BLUE, clamp(Math.log(R / 200 * 10) / Math.log(50)));
  // ---- the knob: R(t)
  const pOf = (t) => (t < T.sweep ? 1 - Math.pow(1 - t / T.sweep, 1.8) : 1);
  const Rof = (t) => 20 * Math.pow(50, pOf(t));
  // ---- hook (stays all reel)
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 200); ctx.scale(p, p); ctx.translate(-540, -200);
    txt("One resistor.", 540, 140, 112, INK, 1, { ...U, scale: p });
    txt("Ring or not?", 540, 268, 112, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  // ---- circuit (card A)
  const CY0 = 480, CY1 = 640;
  function wire(pts, col, w, a) { V.glow(pts, col, w, a, 0); }
  function circuit(t, R, hot) {
    const a = 1, W = 6;
    wire([[130, 511], [130, CY0], [260, CY0]], LINE, W, a); wire([[400, CY0], [480, CY0]], LINE, W, a); wire([[660, CY0], [900, CY0], [900, 525]], LINE, W, a);
    wire([[900, 565], [900, CY1], [130, CY1], [130, 579]], LINE, W, a);
    // source: circle with a step
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(130, 545, 34, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(114, 556); ctx.lineTo(130, 556); ctx.lineTo(130, 534); ctx.lineTo(146, 534); ctx.stroke(); ctx.restore();
    // resistor zigzag (red, glows with the knob)
    const zz = [[260, CY0]]; for (let i = 0; i < 6; i++) zz.push([260 + 140 * (i + 0.5) / 6, CY0 + (i % 2 ? 22 : -22)]); zz.push([400, CY0]);
    V.glow(zz, RED, 9, 1, 18 + 16 * hot, null);
    // inductor: four bumps
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.lineCap = "round"; ctx.beginPath(); for (let i = 0; i < 4; i++) ctx.arc(480 + 45 * (i + 0.5), CY0, 22.5, Math.PI, 2 * Math.PI); ctx.stroke(); ctx.restore();
    // capacitor plates (blue: this is the voltage we plot)
    V.glow([[865, 525], [935, 525]], BLUE, 9, 1, 12, null); V.glow([[865, 565], [935, 565]], BLUE, 9, 1, 12, null);
    txt("R", 330, 540, 56, RED, 1, { ...U }); txt("L", 570, 528, 56, INK, 1, { ...U }); txt("C", 810, 528, 56, BLUE, 1, { ...U });
    txt("10 mH", 570, 608, 44, INK, 1, U); txt("1 μF", 800, 608, 44, INK, 1, U);
  }
  // ---- plot frame (card B)
  function frame(t) {
    ctx.save(); ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 4; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(PX0, Y(VMAX) - 5); ctx.lineTo(PX0, PY0); ctx.lineTo(PX1 + 20, PY0); ctx.stroke();
    ctx.setLineDash([14, 12]); ctx.strokeStyle = "rgba(20,33,61,.45)"; ctx.lineWidth = 3.5; ctx.beginPath(); ctx.moveTo(PX0, Y(1)); ctx.lineTo(PX1 + 20, Y(1)); ctx.stroke(); ctx.setLineDash([]);
    ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 3.5; for (let k = 0; k <= 5; k++) { ctx.beginPath(); ctx.moveTo(X(k * 1e-3), PY0); ctx.lineTo(X(k * 1e-3), PY0 + 12); ctx.stroke(); } ctx.restore();
    txt("voltage across C", 90, 846, 44, INK, 1, { ...U, align: "left" }); txt("1", 100, Y(1), 44, INK, 1, U);
    for (let k = 0; k <= 5; k++) txt(String(k), X(k * 1e-3), PY0 + 42, 44, INK, 1, U);
    txt("time (ms)", 570, 1415, 44, INK, 1, U);
  }
  function live(t) {
    const al = t < 7.8 ? 1 : t < 8.1 ? 1 - seg(t, 7.8, 8.1) : t < T.back ? 0 : seg(t, T.back, T.back + 0.5);
    if (al <= 0.003) return;
    const R = t >= T.back ? 20 : Rof(t), col = colZ(R);
    V.glow(curvePts(R), col, 11, al, 20, null);
    const tr = TM * ((t * 0.9) % 1); V.dot(X(tr), Y(vc(R, tr)), 17, "#fff", al); V.dot(X(tr), Y(vc(R, tr)), 12, col, al, 14);
  }
  const CURVES = [[20, RED, 8.05, "20 Ω", "rings"], [200, PURPLE, 8.35, "200 Ω", "critical"], [1000, BLUE, 8.65, "1000 Ω", "creeps"]];
  function frozen(t) {
    CURVES.forEach(([R, col, t0, v, w], i) => {
      let al = t < t0 ? 0 : 1; if (i === 0) al = (t >= t0 && t < T.back + 0.5) ? 1 : 0; else al = t < t0 ? 0 : 1 - seg(t, T.back, T.back + 0.4);
      if (al <= 0.003) return;
      const fr = clamp((t - t0) / 0.8);
      V.glow(curvePts(R, ez(fr)), col, 11, al, 18, null);
      if (fr >= 1) { const tr = TM * (((t - 0.3) * 0.42) % 1); V.dot(X(tr), Y(vc(R, tr)), 17, "#fff", al); V.dot(X(tr), Y(vc(R, tr)), 12, col, al, 14); }
      const la = seg(t, t0 + 0.35, t0 + 0.65) * (1 - seg(t, T.back, T.back + 0.4)); const ly = 902 + 68 * i;
      if (la > 0.003) { V.glow([[610, ly], [660, ly]], col, 11, la, 12, null); txt(v + "  " + w, 680, ly, 44, INK, la, { ...U, align: "left" }); }
    });
  }
  // ---- card A rows: knob (0-8 s) / rule (8 s on)
  function rowTop(t, R, a) {
    if (a <= 0.003) return;
    txt("R = " + Math.round(R) + " Ω", 540, 412, 72, colZ(R), a, U);
  }
  function rowBottom(t, p, a) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * KT; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, 688); ctx.lineTo(940, 688); ctx.stroke(); ctx.restore();
    const kx = 140 + 800 * p; V.glow([[140, 688], [kx, 688]], colZ(20 * Math.pow(50, p)), 12, a * KT, 10, null);
    V.dot(kx, 688, 32, "#fff", a * KT, 10); V.dot(kx, 688, 22, colZ(20 * Math.pow(50, p)), a * KT, 12);
    txt("20 Ω", 140, 742, 44, INK, a, { ...U, align: "left" }); txt("1000 Ω", 940, 742, 44, INK, a, { ...U, align: "right" });
  }
  function rule(t, a) {
    if (a <= 0.003) return;
    txt("Rings only if R < 200 Ω", 540, 412, 64, RED, a, U);
    // 200 Ω = 2 sqrt(L / C)
    const y = 712, s = 58, parts = [["200 Ω  =  2", 0], ["", 0]];
    const w1 = tw("200 Ω  =  2", s, U), wf = Math.max(tw("L", s * 0.74, U), tw("C", s * 0.74, U)) + s * 0.3, W = w1 + 12 + 34 + wf + 12, x0 = 540 - W / 2;
    txt("200 Ω  =  2", x0, y, s, INK, a, { ...U, align: "left" });
    const rx = x0 + w1 + 8;
    ctx.save(); ctx.globalAlpha = a * KT; ctx.strokeStyle = INK; ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(rx, y + 6); ctx.lineTo(rx + 10, y + 26); ctx.lineTo(rx + 28, y - 44); ctx.lineTo(rx + 34 + wf + 8, y - 44); ctx.stroke(); ctx.restore();
    V.expr([{ f: ["L", "C"] }], rx + 34 + wf / 2 + 2, y, s, INK, a * KT);
  }
  // ---- glass sweep over both cards (its period divides DUR)
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => {
      ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip();
      const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore();
    });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR; KT = 1 - seg(t, DUR - 0.06, DUR);
    const R = t >= T.back ? 20 : Rof(t), p = t >= T.back ? 0 : pOf(t);
    const SA = t < 7.9 ? 1 : t < T.back + 0.1 ? 1 - seg(t, 7.9, 8.3) : seg(t, T.back + 0.1, T.back + 0.6);
    const AA = seg(t, 8.2, 8.6) * (1 - seg(t, T.back - 0.1, T.back + 0.3));
    hook(t);
    const hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2);
    circuit(t, R, SA * hot);
    rowTop(t, R, SA); rowBottom(t, p, SA); rule(t, AA);
    frame(t); frozen(t); live(t);
    sweep(t);
  });
})();
