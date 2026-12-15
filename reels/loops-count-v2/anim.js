// "COUNT THE NON-TOUCHING LOOPS" v2: L1 and L2 share node x1; every pair / triple / quad is checked; Delta, then T = P / Delta.
(function () {
  const { T, GEO, L, g, PAIRS, TRIPS, OKP, OKT, NODES } = window.__CFG;
  const STAGES = [
    { t0: 0, l1: "FOUR LOOPS, ONE SHARED NODE", l2: "WHICH PAIRS ARE VALID?", c2: "#FF0044" },
    { t0: T.l[0], l1: "STEP 1: ADD EVERY LOOP", l2: "ΣL = −1 − 2 − 1 − 3 = −7", c2: "#0072DC", size2: 38 },
    { t0: T.p[0], l1: "STEP 2: PAIRS WITH NO SHARED NODE", l2: "5 OF 6 VALID: ΣLiLj = 15", c2: "#B026FF", size2: 38 },
    { t0: T.tr[0], l1: "STEP 3: TRIPLES, ALL PAIRS CLEAN", l2: "2 OF 4 VALID: SUM = −9", c2: "#0072DC", size2: 38 },
    { t0: T.q, l1: "ALL FOUR TOGETHER?", l2: "L1 TOUCHES L2: NONE", c2: "#FF0044" },
    { t0: T.d, l1: "Δ = 1 − ΣL + ΣLiLj − ΣLiLjLk", l2: "= 1 + 7 + 15 + 9 = 32", c2: "#0072DC", big: true, size2: 44 },
    { t0: T.t, l1: "T = P / Δ", l2: "= 16 / 32 = 1/2", c2: "#B026FF", big: true, size2: 46 },
    { t0: 19.0, l1: "FOUR LOOPS, ONE SHARED NODE", l2: "WHICH PAIRS ARE VALID?", c2: "#FF0044" },
  ];
  const V = CV({ title: "COUNT THE LOOPS", sub: "THAT DO NOT TOUCH", titleSize: 80, subSize: 40, banner: GEO.banner, stages: STAGES, sheen: [T.p[0], T.tr[0], T.d, T.t] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, backOut, hexA, txt, glow, dot, ctx, TWO_PI } = V;
  const NX = [110, 270, 430, 590, 750, 910], NY = 610;
  const INKA = "rgba(20,33,61,.78)";
  const gate = (t) => (t < T.back ? 1 : 0);
  const out = (t) => 1 - seg(t, T.reset, T.reset + 0.5) + seg(t, T.back, T.back + 0.5);
  const win = (t, a, b) => seg(t, a, a + 0.25) * (1 - seg(t, b - 0.25, b));
  const LN = ["L1", "L2", "L3", "L4"];
  // all windows: {t0,t1,loops,col,ok}
  const W = [];
  T.l.forEach((t0, i) => W.push({ t0, t1: t0 + 0.75, loops: [i], col: RED, ok: true }));
  PAIRS.forEach((S, k) => W.push({ t0: T.p[k], t1: T.p[k] + 0.75, loops: S, col: PURPLE, ok: OKP[k] }));
  TRIPS.forEach((S, k) => W.push({ t0: T.tr[k], t1: T.tr[k] + 0.75, loops: S, col: BT, ok: OKT[k] }));
  W.push({ t0: T.q, t1: T.q + 0.75, loops: [0, 1, 2, 3], col: BT, ok: false });
  const shared = (S) => { const n = []; NODES.forEach((a, i) => NODES.forEach((b, j) => { if (S.includes(i) && S.includes(j) && j > i) a.forEach((x) => { if (b.includes(x) && !n.includes(x)) n.push(x); }); })); return n; };
  function hi(t, i) { let best = { a: 0, col: RED }; for (const w of W) if (w.loops.includes(i)) { const a = win(t, w.t0, w.t1); if (a > best.a) best = { a, col: w.ok ? w.col : RED }; }
    if (t >= T.d && t < T.back) { const a = 0.15 + 0.85 * Math.pow(0.5 + 0.5 * Math.sin(TWO_PI * ((t - 0.5 * i) / 2.0)), 2); if (a > best.a) best = { a: a * seg(t, T.d, T.d + 0.4), col: BT }; }
    return { a: best.a * gate(t), col: best.col }; }
  const selfLoop = (i, x, rx, ry) => { const cy = NY - 66, p = []; for (let a = 0; a <= 1.0001; a += 0.02) { const ph = 0.4 + a * (TWO_PI - 0.8); p.push([x + rx * Math.sin(ph), cy + ry * Math.cos(ph)]); } return p; };
  const arcPts = () => { const p = []; for (let u = 0; u <= 1.0001; u += 0.02) p.push([350 + 80 * Math.cos(Math.PI * u), NY + 86 * Math.sin(Math.PI * u)]); return p; };
  const ARC = arcPts();
  const LP = [selfLoop(0, NX[1], 58, 66), ARC, selfLoop(2, NX[3], 58, 66), selfLoop(3, NX[4], 58, 66)];
  const along = (P, u) => { const n = P.length - 1, f = u * n, i = Math.min(n - 1, Math.floor(f)), r = f - i; return [P[i][0] + (P[i + 1][0] - P[i][0]) * r, P[i][1] + (P[i + 1][1] - P[i][1]) * r]; };
  function drawTop(t) {
    const o = out(t);
    txt("TOUCHING = SHARING A NODE", 96, 304, 26, "rgba(20,33,61,.62)", o, { align: "left" });
    txt("FORWARD PATH  P = 2 · 2 · 2 · 2 · 1 = 16", 540, 392, 34, "rgba(20,33,61,.82)", o, { upright: true });
    for (let i = 0; i < 5; i++) {
      const x0 = NX[i] + 18, x1 = NX[i + 1] - 18;
      glow([[x0, NY], [x1, NY]], INKA, 5, o, 0); glow([[x1 - 16, NY - 9], [x1, NY], [x1 - 16, NY + 9]], INKA, 5, o, 0);
      txt(String(g[i]), (x0 + x1) / 2, NY - 30, 34, "rgba(20,33,61,.8)", o, { upright: true });
    }
    txt("R", NX[0] - 4, NY + 50, 36, INKA, o, { math: true }); txt("C", NX[5] + 6, NY + 50, 36, INKA, o, { math: true });
    NX.forEach((x, i) => { const ends = i === 0 || i === 5; dot(x, NY, ends ? 11 : 16, ends ? "#14213D" : "#FFFFFF", o, 0); if (!ends) { ctx.save(); ctx.globalAlpha = o; ctx.strokeStyle = "#14213D"; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(x, NY, 16, 0, 7); ctx.stroke(); ctx.restore(); } });
    // loops
    for (let i = 0; i < 4; i++) {
      const h = hi(t, i), c = h.col;
      glow(LP[i], INKA, 5, o, 0);
      if (i === 1) { glow([[NX[1] + 16, NY + 8], [NX[1] + 2, NY + 24], [NX[1] - 2, NY + 8]].slice(0, 0), INKA, 1, 0, 0); const e = ARC[ARC.length - 1]; glow([[e[0] - 10, e[1] + 14], [e[0], e[1]], [e[0] + 10, e[1] + 14]], INKA, 5, o, 0); }
      if (h.a > 0.003) glow(LP[i], c, 9, h.a * o, 16);
      const col = h.a > 0.5 ? c : INKA;
      if (i === 1) { txt("L2", 350, NY + 135, 46, col, o, { math: true }); txt(String(L[1]).replace("-", "−"), 350, NY + 62, 40, col, o, { upright: true }); }
      else { const x = NX[i === 0 ? 1 : i + 1]; txt(LN[i], x, NY - 66 - 66 - 40, 46, col, o, { math: true }); txt(String(L[i]).replace("-", "−"), x, NY - 66, 40, col, o, { upright: true }); }
    }
    // shared-node flash for a checked invalid selection
    for (const w of W) if (!w.ok && w.loops.length > 1) { const a = win(t, w.t0, w.t1) * gate(t) * o; if (a > 0.003) { const p = 1 + 0.25 * Math.sin(TWO_PI * (t - w.t0) * 2); ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = RED; ctx.lineWidth = 7; ctx.shadowColor = RED; ctx.shadowBlur = 16; ctx.beginPath(); ctx.arc(NX[1], NY, 30 * p, 0, 7); ctx.stroke(); ctx.restore(); txt("TOUCH", 190, NY + 58, 34, RED, a, { upright: true, bold: true }); } }
    // ambient signal: two dots run R -> C every 2.5 s, one circles each loop every 1.25 s
    for (let k = 0; k < 3; k++) { const u = ((t / 2.5) + k / 3) % 1, sx = NX[0] + (NX[5] - NX[0]) * u; dot(sx, NY, 15, "#FFFFFF", o, 18); dot(sx, NY, 10, [BT, PURPLE, RED][k], o, 0); }
    for (let i = 0; i < 8; i++) { const ph = (((t / 1.25) + (i >> 1) * 0.25 + (i & 1) * 0.5) % 1 + 1) % 1; const i0 = i; i = i >> 1; const [x, y] = i === 1 ? along(ARC, ph) : (() => { const P = LP[i]; return along(P, ph); })(); dot(x, y, 12, "#FFFFFF", o * 0.95, 12); dot(x, y, 8, [RED, BT, PURPLE, RED][i], o, 0); i = i0; }
  }
  // verdict of pair k at time t: 0 unchecked, 1 valid, -1 touching
  const verdict = (t, ts, ok) => (t >= ts + 0.25 && t < T.back ? (ok ? 1 : -1) : 0);
  function drawBottom(t) {
    const oo = out(t), gt = gate(t);
    txt("Δ = 1 − ΣL + ΣLiLj − ΣLiLjLk", 540, 872, 44, "rgba(20,33,61,.92)", oo, { upright: true });
    PAIRS.forEach((S, k) => {
      const cx = 240 + (k % 3) * 300, cy = 944 + Math.floor(k / 3) * 64, v = verdict(t, T.p[k], OKP[k]);
      const pop = v ? backOut(clamp((t - T.p[k] - 0.25) / 0.4), 2.0) : 0, active = win(t, T.p[k], T.p[k] + 0.75) * gt;
      const col = v === 0 ? "rgba(20,33,61,.38)" : v > 0 ? PURPLE : RED;
      ctx.save(); ctx.globalAlpha = oo * (0.55 + 0.45 * Math.max(Math.abs(v), active)); ctx.strokeStyle = v === 0 ? "rgba(20,33,61,.22)" : col; ctx.lineWidth = 3 + 2 * active;
      ctx.fillStyle = v === 0 ? "rgba(255,255,255,.35)" : hexA(v > 0 ? PURPLE : RED, 0.12); const rr = (x, y, w, h, r) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); };
      rr(cx - 130, cy - 28, 260, 56, 18); ctx.fill(); ctx.stroke(); ctx.restore();
      txt(LN[S[0]] + " + " + LN[S[1]], cx - 40, cy + 2, 32, v === 0 ? "rgba(20,33,61,.62)" : INKA, oo, { upright: true });
      txt(v === 0 ? "?" : v > 0 ? "✓" : "×", cx + 90, cy + 2 - 3 * (1 - pop), v === 0 ? 34 : 40 * (0.6 + 0.4 * pop), col, oo, { upright: true, bold: true, noRec: true });
    });
    const cL = T.l.filter((x) => t >= x).length, valid = [];
    PAIRS.forEach((S, k) => { if (verdict(t, T.p[k], OKP[k]) > 0) valid.push(S); });
    const pv = valid.map((S) => L[S[0]] * L[S[1]]);
    const tv = []; TRIPS.forEach((S, k) => { if (verdict(t, T.tr[k], OKT[k]) > 0) tv.push(S); });
    const a1 = seg(t, T.l[0], T.l[0] + 0.3) * gt * oo, a2 = seg(t, T.p[0], T.p[0] + 0.3) * gt * oo, a3 = seg(t, T.tr[0], T.tr[0] + 0.3) * gt * oo, ad = seg(t, T.d, T.d + 0.4) * gt * oo;
    const ls = ["−1", "−1 − 2", "−1 − 2 − 1", "−1 − 2 − 1 − 3 = −7"];
    if (a1 > 0.003) txt("ΣL = " + ls[Math.max(cL, 1) - 1], 540, 1092, 40, BT, a1, { upright: true });
    const done2 = t >= T.p[5] + 0.25;
    if (a2 > 0.003) txt("ΣLiLj = " + (pv.length ? pv.join(" + ") : "0") + (done2 ? " = 15" : ""), 540, 1152, 40, PURPLE, a2, { upright: true });
    const done3 = t >= T.tr[3] + 0.25, tvs = tv.map((S) => S.reduce((a, i) => a * L[i], 1));
    if (a3 > 0.003) txt("ΣLiLjLk = " + (tvs.length ? tvs.join(" ").replace(/-/g, "−").replace(/ /g, " + ").replace("+ −", "− ") : "0") + (done3 ? " = −9" : ""), 540, 1212, 40, RED, a3, { upright: true });
    if (ad > 0.003) txt("Δ = 1 + 7 + 15 + 9 = 32", 540, 1278, 54, BT, ad, { upright: true, bold: true });
  }
  function drawChips(t) {
    const gt = gate(t), vp = PAIRS.filter((S, k) => verdict(t, T.p[k], OKP[k]) > 0).length * gt, vt = TRIPS.filter((S, k) => verdict(t, T.tr[k], OKT[k]) > 0).length * gt;
    const d = [["LOOPS", "4", RED], ["VALID PAIRS", vp + " / 6", PURPLE], ["VALID TRIPLES", vt + " / 4", BT]];
    GEO.chips.forEach((c, i) => { txt(d[i][0], c.x + c.w / 2, c.y + 32, 24, "rgba(20,33,61,.72)", 1); txt(d[i][1], c.x + c.w / 2, c.y + 80, 54, d[i][2], 1, { upright: true, bold: true }); });
  }
  V.run((t) => { drawTop(t); drawBottom(t); drawChips(t); });
})();
