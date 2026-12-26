// RC, SWAP THEM (12 s, no voice). Square wave 0/1 V, 500 Hz; R = 10 kOhm, C = 33 nF (tau 0.33 ms). Knob = "swap" p in [0,1]: p = 0 R in series (low-pass, output across C), p = 1 C in series (high-pass, output across R).
// Output shown = (1 - m) vC + m vR with m the swap progress (the ends are the two exact circuits). 0.3-7 s sweep, 8 s answer, 10-11.7 s back; the scroll is 1 ms per second, 12 s = 6 periods, so the loop closes.
//RC-BEGIN
(function (kind, tm) {
  const tau = 0.33, h = 1, a = Math.exp(-h / tau), ph = ((tm % (2 * h)) + 2 * h) % (2 * h), hi = ph < h;
  if (kind === 0) return hi ? 1 : 0;
  const v0 = a / (1 + a), v1 = 1 / (1 + a), vC = hi ? 1 - (1 - v0) * Math.exp(-ph / tau) : v1 * Math.exp(-(ph - h) / tau);
  return kind === 1 ? vC : (hi ? 1 : 0) - vC;
})
//RC-END
;
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  const sg = (kind, tm) => {
    const tau = 0.33, h = 1, a = Math.exp(-h / tau), ph = ((tm % (2 * h)) + 2 * h) % (2 * h), hi = ph < h;
    if (kind === 0) return hi ? 1 : 0;
    const v0 = a / (1 + a), v1 = 1 / (1 + a), vC = hi ? 1 - (1 - v0) * Math.exp(-ph / tau) : v1 * Math.exp(-(ph - h) / tau);
    return kind === 1 ? vC : (hi ? 1 : 0) - vC;
  };
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const mOf = (p) => ez(clamp((p - 0.3) / 0.4));              // swap progress 0..1 (the parts exchange places while p goes 0.3 .. 0.7)
  const colM = (m) => mix(BLUE, RED, m);
  // ---- plot (card B)
  const PX0 = 120, PX1 = 960, WIN = 4, ZY = 1190, PYS = 150, SCR = 1.0;      // 4 ms across 840 px, 1 ms per second of scroll
  const X = (tm, t0) => PX0 + (PX1 - PX0) * (tm - t0) / WIN, Y = (v) => ZY - PYS * v;
  function wavePts(fn, t0) {                                                  // piecewise per half period (jumps are exact edges)
    const pts = []; for (let k = Math.floor(t0) - 1; k <= Math.floor(t0 + WIN) + 1; k++) { for (let i = 0; i <= 48; i++) { const tm = k + 1e-7 + (1 - 2e-7) * i / 48; pts.push([X(tm, t0), Y(fn(tm))]); } }
    return pts.filter((p) => p[0] >= PX0 - 80 && p[0] <= PX1 + 40);
  }
  function clipPlot(draw) { ctx.save(); rrect(GEO.B.x + 20, 990, GEO.B.w - 40, 380, 24); ctx.clip(); draw(); ctx.restore(); }
  // ---- hook
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same two parts.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Swap them.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  // ---- circuit (card A, y 520-900): slot 1 = series, slot 2 = shunt; R and C exchange places while m goes 0 -> 1
  const CY0 = 690, CY1 = 800, S1 = [400, 690], S2 = [620, 745];
  const wire = (pts, col, w, a) => V.glow(pts, col, w, a, 0);
  function partR(cx, cy, ang) {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(ang); ctx.fillStyle = "rgba(255,255,255,.97)"; rrect(-50, -26, 100, 52, 16); ctx.fill();
    const z = [[-50, 0]]; for (let i = 0; i < 6; i++) z.push([-42 + 84 * (i + 0.5) / 6, i % 2 ? 19 : -19]); z.push([50, 0]);
    ctx.restore(); ctx.save(); ctx.translate(cx, cy); ctx.rotate(ang); V.glow(z, RED, 9, 1, 18, null); ctx.restore();
  }
  function partC(cx, cy, ang) {
    ctx.save(); ctx.translate(cx, cy); ctx.rotate(ang); ctx.fillStyle = "rgba(255,255,255,.97)"; rrect(-50, -26, 100, 52, 16); ctx.fill();
    V.glow([[-50, 0], [-14, 0]], LINE, 6, 1, 0, null); V.glow([[14, 0], [50, 0]], LINE, 6, 1, 0, null); V.glow([[-14, -22], [-14, 22]], BLUE, 9, 1, 10, null); V.glow([[14, -22], [14, 22]], BLUE, 9, 1, 10, null); ctx.restore();
  }
  function circuit(t, m) {
    const W = 6;
    wire([[130, 715], [130, CY0], [900, CY0]], LINE, W, 1); wire([[620, CY0], [620, CY1]], LINE, W, 1); wire([[130, 775], [130, CY1], [900, CY1]], LINE, W, 1);
    V.dot(620, CY0, 11, LINE, 1); V.dot(900, CY0, 12, "#fff", 1); V.dot(900, CY1, 12, "#fff", 1);
    ctx.save(); ctx.strokeStyle = LINE; ctx.lineWidth = W; ctx.fillStyle = "rgba(255,255,255,.9)"; ctx.beginPath(); ctx.arc(130, 745, 30, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(114, 757); ctx.lineTo(130, 757); ctx.lineTo(130, 733); ctx.lineTo(146, 733); ctx.lineTo(146, 733); ctx.stroke(); ctx.restore();
    txt("out", 945, 634, 46, INK, 1, U);
    // R: slot 1 -> slot 2, C: slot 2 -> slot 1 (R passes above, C below, so they never collide)
    const lerp = (a, b, f) => a + (b - a) * f, arc = 66 * Math.sin(Math.PI * m);
    partR(lerp(S1[0], S2[0], m), lerp(S1[1], S2[1], m) - arc, (Math.PI / 2) * m);
    partC(lerp(S2[0], S1[0], m), lerp(S2[1], S1[1], m) + arc, (Math.PI / 2) * (1 - m));
    const f1 = m < 0.5 ? 1 - seg(m, 0, 0.03) : seg(m, 0.97, 1), first = m < 0.5;     // labels gone before the parts leave their slots, back after they land (never crossed by a moving part)                          // the labels stay at the two slots and swap text when the parts pass each other
    txt(first ? "R = 10 kΩ" : "C = 33 nF", 400, 618, 46, first ? RED : BLUE, f1, U);
    txt(first ? "C = 33 nF" : "R = 10 kΩ", 690, 745, 46, first ? BLUE : RED, f1, { ...U, align: "left" });
  }
  function plot(t, m, ans) {
    const t0 = SCR * t;
    // dashed input
    clipPlot(() => {
      ctx.save(); ctx.setLineDash([16, 12]); V.glow(wavePts((tm) => sg(0, tm), t0), "rgba(20,33,61,.45)", 4, 1, 0, [16, 12]); ctx.restore();
      ctx.save(); ctx.strokeStyle = "rgba(20,33,61,.3)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(PX0 - 60, Y(0)); ctx.lineTo(PX1 + 30, Y(0)); ctx.stroke(); ctx.restore();
    });
    const live = (a) => { const col = colM(m); clipPlot(() => V.glow(wavePts((tm) => (1 - m) * sg(1, tm) + m * sg(2, tm), t0), col, 11, a, 18, null)); };
    if (t < 7.8) live(1); else if (t < 8.1) live(1 - seg(t, 7.8, 8.1));
    if (t >= T.ret0) live(1);
    // answer: both circuits at once
    if (t >= 8.0) {
      const out = 1 - seg(t, T.ret0, T.ret0 + 0.3), a1 = t < T.ret1 + 0.05 ? seg(t, 8.0, 8.3) : 0;        // the low-pass stays as a ghost while the knob comes back
      const aLP = t < T.ret0 ? seg(t, 8.0, 8.3) : (t < T.ret1 + 0.05 ? 1 : 0), aHP = seg(t, 8.0, 8.3) * out;
      clipPlot(() => { V.glow(wavePts((tm) => sg(1, tm), t0), BLUE, 11, aLP, 18, null); V.glow(wavePts((tm) => sg(2, tm), t0), RED, 11, aHP, 18, null); });
    }
    // scale bar + legend
    V.glow([[PX0, 1395], [PX0 + (PX1 - PX0) / WIN, 1395]], INK, 7, 1, 0, null); V.glow([[PX0, 1383], [PX0, 1407]], INK, 5, 1, 0, null); V.glow([[PX0 + (PX1 - PX0) / WIN, 1383], [PX0 + (PX1 - PX0) / WIN, 1407]], INK, 5, 1, 0, null);
    txt("1 ms", PX0 + 245, 1395, 48, INK, 1, { ...U, align: "left" });
    const la = t < T.rule1 ? 1 : 1, fin = seg(t, 8.0, 8.15) * (1 - seg(t, T.ret0, T.ret0 + 0.1));   // legend swap: "output" out 7.9-8.0 s, then low-pass/high-pass in 8.0-8.15 s; back: out 10.0-10.1, "output" in 10.1-10.25
    ctx.save(); ctx.setLineDash([14, 10]); V.glow([[70, 962], [120, 962]], "rgba(20,33,61,.55)", 5, 1, 0, [14, 10]); ctx.restore(); txt("input", 135, 962, 46, INK, 1, { ...U, align: "left" });
    const oa = t < T.ret0 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.ret0 + 0.1, T.ret0 + 0.25); if (oa > 0.003) { V.glow([[300, 962], [350, 962]], colM(m), 10, oa, 8, null); txt("output", 365, 962, 46, INK, oa, { ...U, align: "left" }); }
    if (fin > 0.003) { V.glow([[300, 962], [350, 962]], BLUE, 10, fin, 8, null); txt("low-pass", 365, 962, 46, INK, fin, { ...U, align: "left" }); V.glow([[600, 962], [650, 962]], RED, 10, fin, 8, null); txt("high-pass", 665, 962, 46, INK, fin, { ...U, align: "left" }); }
  }
  // ---- card A rows
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const col = colM(mOf(p)), kx = 140 + 800 * p, ky = 872;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], col, 12, a, 10, null); V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, col, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), m = mOf(p), sa = SA(t), aa = AA(t);
    hook(t); circuit(t, m);
    if (sa > 0.003) txt("500 Hz square wave in", 540, 554, 56, INK, sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("τ = RC = 0.33 ms, both ways", 540, 554, 54, RED, aa, U); txt("Swap = low-pass ↔ high-pass", 540, 872, 52, INK, aa, U); }
    plot(t, m, 0); sweepGlass(t);
  });
})();
