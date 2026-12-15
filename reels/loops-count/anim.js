// "COUNT THE NON-TOUCHING LOOPS": cascade SFG, three self-loops; Delta built live.
(function () {
  const { T, GEO, L, g } = window.__CFG;
  const STAGES = [
    { t0: 0, l1: "THREE SELF-LOOPS ON A CASCADE", l2: "WHICH ONES TOUCH?", c2: "#FF0044" },
    { t0: T.l[0], l1: "EACH LOOP SITS ON ITS OWN NODE", l2: "ΣL = −1 − 2 − 3 = −6", c2: "#0072DC", size2: 40 },
    { t0: T.p[0], l1: "PAIRS THAT SHARE NO NODE", l2: "ΣLiLj = 2 + 3 + 6 = 11", c2: "#B026FF", size2: 40 },
    { t0: T.tr, l1: "ALL THREE TOGETHER", l2: "L1L2L3 = −6", c2: "#FF0044" },
    { t0: T.d, l1: "Δ = 1 − ΣL + ΣLiLj − L1L2L3", l2: "= 1 + 6 + 11 + 6 = 24", c2: "#0072DC", big: true, size2: 44 },
    { t0: T.t, l1: "T = P / Δ", l2: "= 12 / 24 = 1/2", c2: "#B026FF", big: true, size2: 46 },
    { t0: 17.0, l1: "THREE SELF-LOOPS ON A CASCADE", l2: "WHICH ONES TOUCH?", c2: "#FF0044" },
  ];
  const V = CV({ title: "COUNT THE LOOPS", sub: "THAT DO NOT TOUCH", titleSize: 80, subSize: 40, banner: GEO.banner, stages: STAGES, sheen: [T.p[0], T.tr, T.d] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, hexA, txt, glow, dot, ctx } = V;
  const NX = [130, 310, 500, 690, 880], NY = 570;
  const COL = [RED, BT, PURPLE];
  const gate = (t) => (t < T.back ? 1 : 0);
  const out = (t) => 1 - seg(t, T.reset, T.reset + 0.5) + seg(t, T.back, T.back + 0.5);
  const win = (t, a, b) => seg(t, a, a + 0.3) * (1 - seg(t, b - 0.3, b)); // 0 -> 1 -> 0 between a and b
  // highlight of loop i: individually (loops phase), in a pair, in the triple
  function hi(t, i) {
    let a = 0;
    a = Math.max(a, win(t, T.l[i], 4.5));
    [[0, 1], [0, 2], [1, 2]].forEach((pr, k) => { if (pr.includes(i)) a = Math.max(a, win(t, T.p[k], T.p[k] + 1.25)); });
    a = Math.max(a, win(t, T.tr, T.tr + 1.75));
    return a * gate(t);
  }
  function hcol(t, i) { return t >= T.tr && t < T.tr + 1.75 ? BT : t >= T.p[0] && t < T.p[2] + 1.25 ? PURPLE : RED; }
  function loopPts(i, r) { const cx = NX[i + 1], cy = NY - 58; const p = []; for (let a = 0; a <= 1.0001; a += 0.02) { const th = Math.PI * 0.62 + a * Math.PI * 2 * 0.86 - Math.PI * 0.5; p.push([cx + r * 1.0 * Math.cos(th + Math.PI / 2), cy + r * 1.15 * Math.sin(th + Math.PI / 2)]); } return p; }
  function drawTop(t) {
    const o = out(t);
    // forward branches
    for (let i = 0; i < 4; i++) {
      const x0 = NX[i] + (i === 0 ? 14 : 20), x1 = NX[i + 1] - 20;
      glow([[x0, NY], [x1, NY]], "rgba(20,33,61,.7)", 4, o, 0);
      glow([[x1 - 14, NY - 8], [x1, NY], [x1 - 14, NY + 8]], "rgba(20,33,61,.7)", 4, o, 0);
      txt(String(g[i]), (x0 + x1) / 2, NY + 38, 30, "rgba(20,33,61,.72)", o, { math: true });
    }
    txt("R", NX[0] - 4, NY + 44, 30, "rgba(20,33,61,.8)", o, { math: true });
    txt("C", NX[4] + 2, NY + 44, 30, "rgba(20,33,61,.8)", o, { math: true });
    NX.forEach((x, i) => dot(x, NY, i === 0 || i === 4 ? 10 : 13, i === 0 || i === 4 ? "#14213D" : "#FFFFFF", o, 0));
    NX.forEach((x, i) => { if (i > 0 && i < 4) { ctx.save(); ctx.globalAlpha = o; ctx.strokeStyle = "#14213D"; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(x, NY, 13, 0, 7); ctx.stroke(); ctx.restore(); } });
    for (let i = 0; i < 3; i++) {
      const pts = loopPts(i, 46), a = hi(t, i), c = hcol(t, i);
      glow(pts, "rgba(20,33,61,.62)", 4, o, 0);
      if (a > 0.003) glow(pts, c, 7, a * o, 14);
      const lx = NX[i + 1], ly = NY - 58 - 46 * 1.15 - 22;
      txt("L" + (i + 1) + " = " + String(L[i]).replace("-", "−"), lx, ly, 28, a > 0.5 ? c : "rgba(20,33,61,.7)", o, { math: true });
    }
    // pair bridges: the two loops, joined by a dashed bracket below the line, labelled "share no node"
    [[0, 1], [0, 2], [1, 2]].forEach(([i, j], k) => {
      const a = win(t, T.p[k], T.p[k] + 1.25) * gate(t) * o;
      if (a < 0.003) return;
      const y = NY + 82 + (j - i - 1) * 34;
      glow([[NX[i + 1], NY + 50], [NX[i + 1], y], [NX[j + 1], y], [NX[j + 1], NY + 50]], PURPLE, 4, a, 8, [12, 9]);
      txt("NO SHARED NODE", (NX[i + 1] + NX[j + 1]) / 2, y + 32, 26, PURPLE, a, {});
    });
    const at = win(t, T.tr, T.tr + 1.75) * gate(t) * o;
    if (at > 0.003) txt("ALL THREE: NO SHARED NODE", 540, NY + 150, 28, BT, at, {});
    // ambient signal: a dot runs R -> C every 3 s, and a dot circles each self-loop every 1.5 s
    const u = (t / 3) % 1, sx = NX[0] + (NX[4] - NX[0]) * u;
    dot(sx, NY, 11, "#FFFFFF", o, 14); dot(sx, NY, 7, BT, o, 0);
    for (let i = 0; i < 3; i++) { const th = (t / 1.5) * Math.PI * 2 + i * 2.1, cx = NX[i + 1], cy = NY - 58; dot(cx + 46 * Math.sin(th), cy - 53 * Math.cos(th), 7, "#FFFFFF", o * 0.9, 8); dot(cx + 46 * Math.sin(th), cy - 53 * Math.cos(th), 4.5, COL[i], o, 0); }
    txt("TOUCHING = SHARING A NODE", 96, 304, 26, "rgba(20,33,61,.62)", o, { align: "left" });
  }
  function rowTxt(t, k) {
    const c1 = (t >= T.l[0]) + (t >= T.l[1]) + (t >= T.l[2]), c2 = (t >= T.p[0]) + (t >= T.p[1]) + (t >= T.p[2]);
    const A = ["−1", "−1 − 2", "−1 − 2 − 3 = −6"], Bq = ["2", "2 + 3", "2 + 3 + 6 = 11"];
    return k === 0 ? "ΣL = " + A[Math.max(c1, 1) - 1] : k === 1 ? "ΣLiLj = " + Bq[Math.max(c2, 1) - 1] : "L1L2L3 = (−1)(−2)(−3) = −6";
  }
  function drawBottom(t) {
    const o = out(t) * gate(t) + (t >= T.back ? out(t) : 0);
    const oo = out(t);
    txt("Δ = 1 − ΣL + ΣLiLj − L1L2L3", 540, 880, 46, "rgba(20,33,61,.92)", oo, { upright: true });
    const rows = [[T.l[0], 960, BT, 0], [T.p[0], 1040, PURPLE, 1], [T.tr, 1120, RED, 2]];
    rows.forEach(([t0, y, c, k]) => { const a = seg(t, t0, t0 + 0.4) * gate(t) * oo; if (a > 0.003) txt(rowTxt(t, k), 540, y, 42, c, a, { upright: true }); });
    const ad = seg(t, T.d, T.d + 0.4) * gate(t) * oo;
    if (ad > 0.003) { txt("Δ = 1 + 6 + 11 + 6 = 24", 540, 1215, 56, BT, ad, { upright: true, bold: true }); }
    const at = seg(t, T.t, T.t + 0.4) * gate(t) * oo;
    if (at > 0.003) { txt("T = P / Δ = 12 / 24 = 1/2", 540, 1290, 40, PURPLE, at * 0.0 + at, { upright: true }); }
  }
  function drawChips(t) {
    const g1 = gate(t), c1 = ((t >= T.l[0]) + (t >= T.l[1]) + (t >= T.l[2])) * g1, c2 = ((t >= T.p[0]) + (t >= T.p[1]) + (t >= T.p[2])) * g1, c3 = (t >= T.tr ? 1 : 0) * g1;
    const d = [["LOOPS", c1 + " / 3", RED], ["PAIRS", c2 + " / 3", PURPLE], ["TRIPLE", c3 + " / 1", BT]];
    GEO.chips.forEach((c, i) => { txt(d[i][0], c.x + c.w / 2, c.y + 32, 24, "rgba(20,33,61,.72)", 1); txt(d[i][1], c.x + c.w / 2, c.y + 80, 54, d[i][2], 1, { upright: true, bold: true }); });
  }
  V.run((t) => { drawTop(t); drawBottom(t); drawChips(t); });
})();
